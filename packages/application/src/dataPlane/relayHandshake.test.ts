import { describe, expect, it } from "vitest";
import { generateExchangeKeypair, generateSigningKeypair } from "@dev-mesh/crypto";
import { createNonceCache } from "../useCases/actionAuth";
import { deriveRoomId } from "./relayHandshake";
import {
  BROWSER_ID,
  NOW,
  RUNNER_ID,
  SESSION,
  connect,
  expectOk,
  makeInitiator,
  makeResponder,
  makeWorld,
  mintTicket,
} from "./testFixtures";

const text = (value: string) => new TextEncoder().encode(value);

describe("room id", () => {
  it("is opaque, stable and unlinkable across names and workspaces", async () => {
    const key = "A".repeat(43);
    const a = await deriveRoomId(key, "dev_1", "main");
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).toBe(await deriveRoomId(key, "dev_1", "main"));
    expect(a).not.toContain("main");
    expect(a).not.toContain("dev_1");
    expect(await deriveRoomId(key, "dev_1", "other")).not.toBe(a);
    expect(await deriveRoomId(key, "dev_2", "main")).not.toBe(a);
    expect(await deriveRoomId("B".repeat(43), "dev_1", "main")).not.toBe(a);
    expect(await deriveRoomId(key, "dev_1", "main", "preview")).not.toBe(a);
    // No ambiguity between field boundaries.
    expect(await deriveRoomId(key, "dev_1m", "ain")).not.toBe(a);
  });

  it("rejects keys of the wrong length", async () => {
    await expect(deriveRoomId("short", "d", "s")).rejects.toThrow(RangeError);
  });
});

describe("relay handshake", () => {
  it("establishes a mutually authenticated session and exchanges frames both ways", async () => {
    const world = await makeWorld();
    const { browser, runner } = await connect(world);
    const typed = await browser.seal({
      channel: "pty",
      streamId: 1,
      type: "data",
      payload: text("ls\n"),
    });
    const received = await runner.open(typed);
    expect(received.ok && new TextDecoder().decode(received.frame.payload)).toBe("ls\n");
    const output = await runner.seal({
      channel: "pty",
      streamId: 1,
      type: "data",
      payload: text("a b"),
    });
    const shown = await browser.open(output);
    expect(shown.ok && new TextDecoder().decode(shown.frame.payload)).toBe("a b");
  });

  it("uses a different key per direction", async () => {
    const world = await makeWorld();
    const { browser, runner } = await connect(world);
    const fromBrowser = await browser.seal({
      channel: "pty",
      streamId: 1,
      type: "data",
      payload: text("x"),
    });
    // Reflected back to the sender: must not open.
    expect((await browser.open(fromBrowser)).ok).toBe(false);
    const fromRunner = await runner.seal({
      channel: "pty",
      streamId: 1,
      type: "data",
      payload: text("x"),
    });
    expect((await runner.open(fromRunner)).ok).toBe(false);
  });

  it("derives fresh keys per connection", async () => {
    const world = await makeWorld();
    const one = await connect(world);
    const two = await connect(world);
    const wire = await one.browser.seal({
      channel: "pty",
      streamId: 1,
      type: "data",
      payload: text("x"),
    });
    expect((await two.runner.open(wire)).ok).toBe(false);
  });

  it("shows a passive relay neither identities, ticket nor session names", async () => {
    const world = await makeWorld();
    const { transcript } = await connect(world);
    const wire = transcript.map((payload) => String.fromCharCode(...payload)).join("\n");
    for (const secret of [
      world.runner.publicKey,
      world.browser.publicKey,
      BROWSER_ID,
      RUNNER_ID,
      "ticket",
      SESSION,
      "ws_1",
    ]) {
      expect(wire).not.toContain(secret);
    }
  });

  it("defeats a relay that substitutes the runner's ephemeral key", async () => {
    const world = await makeWorld();
    const initiator = await makeInitiator(world);
    const responder = makeResponder(world);
    const challenge = expectOk(await responder.receive(await initiator.start())).reply!;
    // The relay swaps eph_r for its own key and keeps everything else.
    const forged = JSON.parse(new TextDecoder().decode(challenge.subarray(1)));
    forged.eph = (await generateExchangeKeypair()).publicKey;
    const tampered = new Uint8Array([challenge[0]!, ...text(JSON.stringify(forged))]);
    const step = await initiator.receive(tampered);
    expect(step).toMatchObject({ ok: false });
    expect(initiator.state).toBe("failed");
  });

  it("defeats a full man in the middle that runs its own handshake with each side", async () => {
    const world = await makeWorld();
    const attackerKeys = await generateSigningKeypair();
    const initiator = await makeInitiator(world);
    // The relay impersonates the runner with its own identity.
    const evil = makeResponder({ ...world, runner: attackerKeys });
    const challenge = expectOk(await evil.receive(await initiator.start())).reply!;
    expect(await initiator.receive(challenge)).toEqual({
      ok: false,
      reason: "RUNNER_KEY_MISMATCH",
    });
  });

  it("defeats a relay that substitutes the browser's ephemeral key", async () => {
    const world = await makeWorld();
    const initiator = await makeInitiator(world);
    const responder = makeResponder(world);
    const hello = await initiator.start();
    // The relay swaps eph_i for its own key before the runner sees the hello.
    const forged = JSON.parse(new TextDecoder().decode(hello.subarray(1)));
    forged.eph = (await generateExchangeKeypair()).publicKey;
    const swapped = new Uint8Array([hello[0]!, ...text(JSON.stringify(forged))]);
    const challenge = expectOk(await responder.receive(swapped)).reply!;
    // The real browser derived its transcript from the key it sent, so nothing lines up.
    expect(await initiator.receive(challenge)).toEqual({ ok: false, reason: "DECRYPT_FAILED" });
  });

  it("defeats a relay that opens the browser's auth message with its own keys", async () => {
    const world = await makeWorld();
    const initiator = await makeInitiator(world);
    const responder = makeResponder(world);
    const hello = await initiator.start();
    const challenge = expectOk(await responder.receive(hello)).reply!;
    const auth = expectOk(await initiator.receive(challenge)).reply!;
    // A second runner session (the relay's own endpoint) cannot read an auth bound to another exchange.
    const decoy = makeResponder(world);
    await decoy.receive(await (await makeInitiator(world)).start());
    expect(await decoy.receive(auth)).toEqual({ ok: false, reason: "DECRYPT_FAILED" });
    expect(expectOk(await responder.receive(auth)).channel).not.toBeNull();
  });

  it("rejects a recorded auth message replayed by the relay on a new connection", async () => {
    const world = await makeWorld();
    const nonces = createNonceCache();
    const first = await makeInitiator(world);
    const firstResponder = makeResponder(world, { nonces });
    const auth = expectOk(
      await first.receive(expectOk(await firstResponder.receive(await first.start())).reply!),
    ).reply!;
    expectOk(await firstResponder.receive(auth));

    const second = await makeInitiator(world);
    const secondResponder = makeResponder(world, { nonces });
    await secondResponder.receive(await second.start());
    expect((await secondResponder.receive(auth)).ok).toBe(false);
  });

  it("rejects a reused ticket on a second connection", async () => {
    const world = await makeWorld();
    const nonces = createNonceCache();
    const ticket = await mintTicket(world);
    for (const attempt of [0, 1]) {
      const initiator = await makeInitiator(world, { ticket });
      const responder = makeResponder(world, { nonces });
      const challenge = expectOk(await responder.receive(await initiator.start())).reply!;
      const auth = expectOk(await initiator.receive(challenge)).reply!;
      const step = await responder.receive(auth);
      if (attempt === 0) expect(step.ok).toBe(true);
      else expect(step).toEqual({ ok: false, reason: "TICKET_REJECTED", ticketReason: "REPLAY" });
    }
  });

  it("rejects expired tickets, wrong targets and wrong sessions with the ticket reason", async () => {
    const world = await makeWorld();
    const cases = [
      [await mintTicket(world, { nowMs: NOW - 120_000 }), "EXPIRED"],
      [await mintTicket(world, { targetDeviceId: "dev_elsewhere" }), "TARGET_MISMATCH"],
      [await mintTicket(world, { sessionName: "other" }), "TARGET_MISMATCH"],
    ] as const;
    for (const [ticket, reason] of cases) {
      const initiator = await makeInitiator(world, { ticket });
      const responder = makeResponder(world);
      const challenge = expectOk(await responder.receive(await initiator.start())).reply!;
      const auth = expectOk(await initiator.receive(challenge)).reply!;
      expect(await responder.receive(auth)).toEqual({
        ok: false,
        reason: "TICKET_REJECTED",
        ticketReason: reason,
      });
    }
  });

  it("rejects an initiator that is not a pinned owner", async () => {
    const world = await makeWorld();
    const initiator = await makeInitiator(world);
    const responder = makeResponder(world, { owners: [world.owners[1]!] });
    const challenge = expectOk(await responder.receive(await initiator.start())).reply!;
    const auth = expectOk(await initiator.receive(challenge)).reply!;
    expect(await responder.receive(auth)).toEqual({ ok: false, reason: "INITIATOR_NOT_OWNER" });
  });

  it("rejects an owner who presents a ticket another owner signed", async () => {
    const world = await makeWorld();
    const { createAttachTicket } = await import("./attachTicket");
    const ticket = await createAttachTicket({
      signPrivateKey: world.otherOwner.privateKey,
      workspaceId: "ws_1",
      issuerDeviceId: "dev_other",
      targetDeviceId: RUNNER_ID,
      purpose: "pty",
      sessionName: SESSION,
      nowMs: NOW,
    });
    const initiator = await makeInitiator(world, { ticket });
    const responder = makeResponder(world);
    const challenge = expectOk(await responder.receive(await initiator.start())).reply!;
    const auth = expectOk(await initiator.receive(challenge)).reply!;
    expect(await responder.receive(auth)).toEqual({ ok: false, reason: "TICKET_ISSUER_MISMATCH" });
  });

  it("rejects a hello for another room", async () => {
    const world = await makeWorld();
    const initiator = await makeInitiator(world, {
      roomId: await deriveRoomId("B".repeat(43), "d", "s"),
    });
    const responder = makeResponder(world);
    expect(await responder.receive(await initiator.start())).toEqual({
      ok: false,
      reason: "ROOM_MISMATCH",
    });
  });

  it("is a strict state machine", async () => {
    const world = await makeWorld();
    const initiator = await makeInitiator(world);
    const responder = makeResponder(world);
    expect(initiator.state).toBe("new");
    expect(await initiator.receive(new Uint8Array([2, 1]))).toMatchObject({ ok: false });
    const fresh = await makeInitiator(world);
    const hello = await fresh.start();
    await expect(fresh.start()).rejects.toThrow();
    expect(responder.state).toBe("awaiting-hello");
    expectOk(await responder.receive(hello));
    expect(responder.state).toBe("awaiting-auth");
    // A second hello in the auth state is refused and ends the handshake.
    expect(await responder.receive(hello)).toMatchObject({ ok: false });
    expect(responder.state).toBe("failed");
    expect(await responder.receive(hello)).toEqual({ ok: false, reason: "UNEXPECTED_MESSAGE" });
  });

  it("refuses garbage payloads without throwing", async () => {
    const world = await makeWorld();
    const responder = makeResponder(world);
    expect(await responder.receive(new Uint8Array(0))).toMatchObject({ ok: false });
    expect(await makeResponder(world).receive(text("\u0001{not json"))).toMatchObject({
      ok: false,
    });
  });
});
