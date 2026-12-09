import { describe, expect, it } from "vitest";
import { base64urlEncode, canonicalJson, signCanonical } from "@dev-mesh/crypto";
import { createNonceCache } from "../useCases/actionAuth";
import {
  ATTACH_TICKET_DOMAIN,
  createAttachTicket,
  parseAttachTicket,
  verifyAttachTicket,
  type ExpectedAttach,
} from "./attachTicket";
import {
  BROWSER_ID,
  NOW,
  RUNNER_ID,
  SESSION,
  WORKSPACE_ID,
  makeWorld,
  mintTicket,
} from "./testFixtures";

const expected: ExpectedAttach = {
  workspaceId: WORKSPACE_ID,
  targetDeviceId: RUNNER_ID,
  purpose: "pty",
  name: SESSION,
};

async function verify(
  ticket: string,
  world: Awaited<ReturnType<typeof makeWorld>>,
  extra: {
    nowMs?: number;
    expected?: ExpectedAttach;
    seen?: ReturnType<typeof createNonceCache>;
  } = {},
) {
  return verifyAttachTicket({
    ticket,
    ownerPublicKeys: world.owners,
    expected: extra.expected ?? expected,
    seenNonces: extra.seen ?? createNonceCache(),
    nowMs: extra.nowMs ?? NOW + 1_000,
  });
}

describe("attach ticket", () => {
  it("accepts a fresh ticket from an owner", async () => {
    const world = await makeWorld();
    const result = await verify(await mintTicket(world), world);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ticket.name).toBe(SESSION);
      expect(result.signer.deviceId).toBe(BROWSER_ID);
    }
  });

  it("rejects a replayed ticket and does not burn the nonce on other failures", async () => {
    const world = await makeWorld();
    const ticket = await mintTicket(world);
    const seen = createNonceCache();
    const wrong = await verify(ticket, world, { seen, expected: { ...expected, name: "other" } });
    expect(wrong).toEqual({ ok: false, reason: "TARGET_MISMATCH" });
    expect((await verify(ticket, world, { seen })).ok).toBe(true);
    expect(await verify(ticket, world, { seen })).toEqual({ ok: false, reason: "REPLAY" });
  });

  it("rejects an expired ticket and one from the future", async () => {
    const world = await makeWorld();
    const ticket = await mintTicket(world, { ttlMs: 10_000 });
    expect(await verify(ticket, world, { nowMs: NOW + 10_000 })).toEqual({
      ok: false,
      reason: "EXPIRED",
    });
    const future = await mintTicket(world, { nowMs: NOW + 60_000 });
    expect(await verify(future, world)).toEqual({ ok: false, reason: "EXPIRED" });
  });

  it("refuses to mint a ticket longer than 60 seconds", async () => {
    const world = await makeWorld();
    await expect(mintTicket(world, { ttlMs: 60_001 })).rejects.toThrow(RangeError);
    await expect(mintTicket(world, { ttlMs: 0 })).rejects.toThrow(RangeError);
  });

  it("rejects a correctly signed ticket whose lifetime exceeds 60 seconds", async () => {
    const world = await makeWorld();
    const body = {
      v: 1,
      workspaceId: WORKSPACE_ID,
      issuerDeviceId: BROWSER_ID,
      targetDeviceId: RUNNER_ID,
      purpose: "pty",
      name: SESSION,
      nonce: "n".repeat(22),
      issuedAt: NOW,
      expiresAt: NOW + 3_600_000,
    };
    const signature = await signCanonical(world.browser.privateKey, {
      domain: ATTACH_TICKET_DOMAIN,
      body,
    });
    const ticket = `${base64urlEncode(new TextEncoder().encode(canonicalJson(body)))}.${signature}`;
    expect(await verify(ticket, world)).toEqual({ ok: false, reason: "TTL_TOO_LONG" });
  });

  it("rejects a wrong target device, workspace, session and purpose", async () => {
    const world = await makeWorld();
    const ticket = await mintTicket(world);
    for (const patch of [
      { targetDeviceId: "dev_other_runner" },
      { workspaceId: "ws_2" },
      { name: "other-session" },
    ]) {
      expect(await verify(ticket, world, { expected: { ...expected, ...patch } })).toEqual({
        ok: false,
        reason: "TARGET_MISMATCH",
      });
    }
    expect(await verify(ticket, world, { expected: { ...expected, purpose: "preview" } })).toEqual({
      ok: false,
      reason: "PURPOSE_MISMATCH",
    });
  });

  it("rejects a tampered body and a swapped signature", async () => {
    const world = await makeWorld();
    const ticket = await mintTicket(world);
    const [body, signature] = ticket.split(".") as [string, string];
    const other = (await mintTicket(world, { sessionName: "x" })).split(".")[0]!;
    expect(await verify(`${other}.${signature}`, world)).toEqual({
      ok: false,
      reason: "BAD_SIGNATURE",
    });
    const flipped = `${body.slice(0, -2)}${body.endsWith("AA") ? "BB" : "AA"}`;
    expect((await verify(`${flipped}.${signature}`, world)).ok).toBe(false);
  });

  it("rejects signers that are not active owners", async () => {
    const world = await makeWorld();
    const ticket = await mintTicket(world);
    const only = (key: (typeof world.owners)[number]) => ({ ...world, owners: [key] });
    const owner = world.owners[0]!;
    expect(await verify(ticket, only({ ...owner, role: "runner" }))).toEqual({
      ok: false,
      reason: "NOT_OWNER",
    });
    expect(await verify(ticket, only({ ...owner, role: "guest" }))).toEqual({
      ok: false,
      reason: "NOT_OWNER",
    });
    expect(await verify(ticket, only({ ...owner, revokedAt: NOW - 1 }))).toEqual({
      ok: false,
      reason: "NOT_OWNER",
    });
    expect(await verify(ticket, { ...world, owners: [] })).toEqual({
      ok: false,
      reason: "NOT_OWNER",
    });
  });

  it("rejects a ticket signed by a key that only claims an owner id", async () => {
    const world = await makeWorld();
    const forged = await createAttachTicket({
      signPrivateKey: world.runner.privateKey,
      workspaceId: WORKSPACE_ID,
      issuerDeviceId: BROWSER_ID,
      targetDeviceId: RUNNER_ID,
      purpose: "pty",
      sessionName: SESSION,
      nowMs: NOW,
    });
    expect(await verify(forged, world)).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("fails closed when the replay cache is full", async () => {
    const world = await makeWorld();
    const seen = createNonceCache({ maxEntries: 1 });
    expect((await verify(await mintTicket(world), world, { seen })).ok).toBe(true);
    expect(await verify(await mintTicket(world), world, { seen })).toEqual({
      ok: false,
      reason: "NONCE_CACHE_FULL",
    });
  });

  it("rejects malformed tickets", async () => {
    const world = await makeWorld();
    for (const junk of ["", "abc", "a.b.c", "!!.!!", `${"x".repeat(5000)}.y`]) {
      expect(await verify(junk, world)).toEqual({ ok: false, reason: "MALFORMED" });
    }
    expect(parseAttachTicket(await mintTicket(world))?.body.purpose).toBe("pty");
  });

  it("supports preview tickets", async () => {
    const world = await makeWorld();
    const ticket = await createAttachTicket({
      signPrivateKey: world.browser.privateKey,
      workspaceId: WORKSPACE_ID,
      issuerDeviceId: BROWSER_ID,
      targetDeviceId: RUNNER_ID,
      purpose: "preview",
      previewId: "pv_1",
      nowMs: NOW,
    });
    const result = await verify(ticket, world, {
      expected: { ...expected, purpose: "preview", name: "pv_1" },
    });
    expect(result.ok).toBe(true);
  });
});
