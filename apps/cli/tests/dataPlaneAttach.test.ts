import { encodeRelayEnvelope, encodeResizePayload } from "@dev-mesh/application";
import { describe, expect, it } from "vitest";
import { DATA_PLANE_CLOSE } from "../src/dataPlane/attachHost";
import {
  NOW,
  RUNNER_ID,
  SESSION,
  bytesContain,
  connectRoute1,
  makeHost,
  mintTicket,
  openPolicy,
  turn,
  until,
} from "./support/dataPlane";

const CLOSE = DATA_PLANE_CLOSE;

async function settle(times = 20): Promise<void> {
  for (let i = 0; i < times; i += 1) await turn();
}

describe("attach: authentication fails closed before any PTY exists", () => {
  it("closes 4401 when the client sends garbage instead of a hello", async () => {
    const fx = await makeHost();
    const { socket, handler } = await connectRoute1(fx, { handshake: false });
    handler.message(encodeRelayEnvelope("browser", new Uint8Array([1, 2, 3, 4])));
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.unauthorized);
    expect(fx.ptys).toHaveLength(0);
  });

  it("closes 4401 on a message that is not a relay envelope", async () => {
    const fx = await makeHost();
    const { socket, handler } = await connectRoute1(fx, { handshake: false });
    handler.message(new Uint8Array([9, 9, 9]));
    expect(socket.closed?.code).toBe(CLOSE.unauthorized);
    expect(fx.ptys).toHaveLength(0);
  });

  it("closes 4401 for a ticket signed by a key that is not a pinned owner", async () => {
    const fx = await makeHost();
    const ticket = await mintTicket(fx.world, { signWith: fx.world.stranger });
    const { socket, client } = await connectRoute1(fx, { ticket, handshake: false });
    await client.attempt();
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.unauthorized);
    expect(fx.ptys).toHaveLength(0);
  });

  it("closes 4401 for an expired ticket", async () => {
    const fx = await makeHost();
    const ticket = await mintTicket(fx.world, { nowMs: NOW - 10 * 60_000 });
    const { socket, client } = await connectRoute1(fx, { ticket, handshake: false });
    await client.attempt();
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.unauthorized);
  });

  it("closes 4401 for a ticket minted for another device", async () => {
    const fx = await makeHost();
    const ticket = await mintTicket(fx.world, { targetDeviceId: "dev_someone_else" });
    const { socket, client } = await connectRoute1(fx, { ticket, handshake: false });
    await client.attempt();
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.unauthorized);
    expect(fx.ptys).toHaveLength(0);
  });

  it("closes 4401 for a ticket minted for another session", async () => {
    const fx = await makeHost();
    const ticket = await mintTicket(fx.world, { sessionName: "dev-other" });
    const { socket, client } = await connectRoute1(fx, { ticket, handshake: false });
    await client.attempt();
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.unauthorized);
    expect(fx.ptys).toHaveLength(0);
  });

  it("accepts a ticket once and refuses its replay with 4401", async () => {
    const fx = await makeHost();
    const ticket = await mintTicket(fx.world);
    const first = await connectRoute1(fx, { ticket });
    expect(first.client.channel).not.toBeNull();
    const replay = await connectRoute1(fx, { ticket, handshake: false });
    await replay.client.attempt();
    await until(() => replay.socket.closed !== null, "close");
    expect(replay.socket.closed?.code).toBe(CLOSE.unauthorized);
    expect(fx.ptys).toHaveLength(0);
  });

  it("closes 4401 without a usable session name", async () => {
    const fx = await makeHost();
    for (const session of [null, "", "has space", "a\nb", "x".repeat(65)]) {
      const socket = (await connectRoute1(fx, { session: session ?? null, handshake: false }))
        .socket;
      expect(socket.closed?.code).toBe(CLOSE.unauthorized);
    }
  });

  it("closes 4401 when the handshake does not finish in time", async () => {
    const fx = await makeHost({ handshakeTimeoutMs: 20 });
    const { socket } = await connectRoute1(fx, { handshake: false });
    await until(() => socket.closed !== null, "timeout close");
    expect(socket.closed?.code).toBe(CLOSE.unauthorized);
  });

  it("rate limits an address after repeated failed handshakes (4429), not others", async () => {
    const fx = await makeHost({ authFailureLimit: 3 });
    for (let i = 0; i < 3; i += 1) {
      const { socket, handler } = await connectRoute1(fx, {
        handshake: false,
        remote: "100.1.1.1",
      });
      handler.message(new Uint8Array([1]));
      expect(socket.closed?.code).toBe(CLOSE.unauthorized);
    }
    const blocked = await connectRoute1(fx, { handshake: false, remote: "100.1.1.1" });
    expect(blocked.socket.closed?.code).toBe(CLOSE.rateLimited);
    const other = await connectRoute1(fx, { handshake: false, remote: "100.2.2.2" });
    expect(other.socket.closed).toBeNull();
    // The window expires.
    fx.now += 61_000;
    const later = await connectRoute1(fx, { handshake: false, remote: "100.1.1.1" });
    expect(later.socket.closed).toBeNull();
  });
});

describe("attach: policy", () => {
  it("closes 4403 when the session is not in the allowlist, after authentication", async () => {
    const fx = await makeHost();
    const { socket, client } = await connectRoute1(fx, {
      session: "private",
      ticketOptions: { sessionName: "private" },
    });
    expect(client.channel).not.toBeNull();
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.forbidden);
    expect(fx.ptys).toHaveLength(0);
  });

  it("closes 4403 when the data plane is off in the policy", async () => {
    const fx = await makeHost({ policy: { ...openPolicy(), allowPty: false } });
    const { socket } = await connectRoute1(fx);
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.forbidden);
  });

  it("re-checks the policy when the browser finally opens the stream", async () => {
    const fx = await makeHost();
    const { socket, client } = await connectRoute1(fx);
    fx.policy = openPolicy({ allowedSessions: [] });
    await client.open(80, 24);
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.forbidden);
    expect(fx.ptys).toHaveLength(0);
  });

  it("closes 4404 when the tmux session vanished", async () => {
    const fx = await makeHost();
    fx.existing.clear();
    const { socket, client } = await connectRoute1(fx);
    await client.open(80, 24);
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.notFound);
    expect(fx.ptys).toHaveLength(0);
  });

  it("limits concurrent attached clients (4503)", async () => {
    const fx = await makeHost({ policy: openPolicy({ maxAttachedClients: 2 }) });
    const a = await connectRoute1(fx);
    const b = await connectRoute1(fx);
    await a.client.open(80, 24);
    await b.client.open(80, 24);
    await until(() => fx.ptys.length === 2, "two PTYs");
    const c = await connectRoute1(fx);
    await until(() => c.socket.closed !== null, "third refused");
    expect(c.socket.closed?.code).toBe(CLOSE.busy);
    expect(fx.ptys).toHaveLength(2);
    // A slot frees up when one client leaves.
    a.handler.closed();
    expect(fx.host.attachedClients).toBe(1);
    const d = await connectRoute1(fx);
    await d.client.open(80, 24);
    await until(() => fx.ptys.length === 3, "a slot was reusable");
  });
});

describe("attach: the PTY bridge", () => {
  it("attaches with an exact-match tmux command, a clean environment and a clamped size", async () => {
    const fx = await makeHost();
    const { socket, client } = await connectRoute1(fx);
    await client.open(100, 30);
    await client.waitForFrame("open");
    expect(socket.closed).toBeNull();
    const [pty] = fx.ptys;
    expect(pty?.spec.file).toBe("tmux");
    expect(pty?.spec.args).toEqual(["attach-session", "-t", `=${SESSION}`]);
    expect(pty?.spec).toMatchObject({ cols: 100, rows: 30 });
    expect(Object.keys(pty?.spec.env ?? {}).sort()).toEqual(["HOME", "LANG", "PATH", "TERM"]);
    expect(JSON.stringify(pty?.spec.env)).not.toContain("must-not-leak");
  });

  it("clamps absurd sizes at open and on resize", async () => {
    const fx = await makeHost();
    const { client } = await connectRoute1(fx);
    await client.open(60_000, 1);
    await client.waitForFrame("open");
    expect(fx.ptys[0]?.spec).toMatchObject({ cols: 400, rows: 5 });
    await client.send({ type: "resize", payload: encodeResizePayload(1, 60_000) });
    await until(() => fx.ptys[0]?.resizes.length === 1, "resize");
    expect(fx.ptys[0]?.resizes[0]).toEqual({ cols: 20, rows: 200 });
  });

  it("carries keystrokes in and output out, sealed end to end", async () => {
    const fx = await makeHost();
    const { socket, client } = await connectRoute1(fx);
    await client.open(80, 24);
    await client.waitForFrame("open");
    await client.send({ type: "data", payload: new TextEncoder().encode("ls --secret-flag\r") });
    await until(() => fx.ptys[0]?.writes.length === 1, "keystrokes");
    expect(fx.ptys[0]?.written).toBe("ls --secret-flag\r");

    fx.ptys[0]?.emit("TOP-SECRET-OUTPUT");
    await until(() => socket.sent.length >= 4, "output frame");
    expect(await client.dataText()).toBe("TOP-SECRET-OUTPUT");
    for (const bytes of socket.sent) {
      expect(bytesContain(bytes, "TOP-SECRET-OUTPUT")).toBe(false);
      expect(bytesContain(bytes, "ls --secret-flag")).toBe(false);
    }
    // Nothing the user typed or saw is logged.
    expect(fx.logs.join("\n")).not.toContain("SECRET");
  });

  it("splits large output into frames the channel accepts", async () => {
    const fx = await makeHost();
    const { client } = await connectRoute1(fx);
    await client.open(80, 24);
    await client.waitForFrame("open");
    fx.ptys[0]?.emit(new Uint8Array(100_000).fill(65));
    for (let i = 0; i < 400; i += 1) {
      await client.drain();
      if (client.frames.filter((f) => f.type === "data").length >= 4) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const total = client.frames
      .filter((f) => f.type === "data")
      .reduce((sum, f) => sum + f.payload.length, 0);
    expect(total).toBe(100_000);
  });

  it("answers a ping with the same payload", async () => {
    const fx = await makeHost();
    const { client } = await connectRoute1(fx);
    await client.open(80, 24);
    await client.waitForFrame("open");
    await client.send({ type: "ping", payload: new Uint8Array([7, 7]) });
    const pong = await client.waitForFrame("ping");
    expect([...pong.payload]).toEqual([7, 7]);
  });

  it("detach kills only the attach process and frees the slot", async () => {
    const fx = await makeHost();
    const { socket, client } = await connectRoute1(fx);
    await client.open(80, 24);
    await client.waitForFrame("open");
    expect(fx.host.attachedClients).toBe(1);
    await client.send({ type: "close" });
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.normal);
    expect(fx.ptys).toHaveLength(1);
    expect(fx.ptys[0]?.kills).toBe(1);
    expect(fx.host.attachedClients).toBe(0);
    // The logs say the tmux session lives on.
    expect(fx.logs.join("\n")).toContain("keeps running");
  });

  it("a dropped socket also kills the attach process", async () => {
    const fx = await makeHost();
    const { handler, client } = await connectRoute1(fx);
    await client.open(80, 24);
    await client.waitForFrame("open");
    handler.closed();
    expect(fx.ptys[0]?.kills).toBe(1);
    expect(fx.host.attachedClients).toBe(0);
  });

  it("tells the browser when the tmux client exits", async () => {
    const fx = await makeHost();
    const { socket, client } = await connectRoute1(fx);
    await client.open(80, 24);
    await client.waitForFrame("open");
    fx.ptys[0]?.exit(0);
    const closing = await client.waitForFrame("close");
    expect(new TextDecoder().decode(closing.payload)).toBe("exit");
    await until(() => socket.closed !== null, "socket close");
    expect(socket.closed?.code).toBe(CLOSE.normal);
  });

  it("drops a client that cannot keep up (1013)", async () => {
    const fx = await makeHost();
    const { socket, client } = await connectRoute1(fx);
    await client.open(80, 24);
    await client.waitForFrame("open");
    socket.buffered = 8 * 1024 * 1024;
    fx.ptys[0]?.emit("more");
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.slowConsumer);
    expect(fx.ptys[0]?.kills).toBe(1);
  });

  it("rejects a duplicate open and a frame on another stream with 4400", async () => {
    const fx = await makeHost();
    const a = await connectRoute1(fx);
    await a.client.open(80, 24);
    await a.client.waitForFrame("open");
    await a.client.open(80, 24);
    await until(() => a.socket.closed !== null, "close");
    expect(a.socket.closed?.code).toBe(CLOSE.protocol);
    expect(fx.ptys).toHaveLength(1);

    const b = await connectRoute1(fx);
    await b.client.send({ type: "data", streamId: 9 });
    await until(() => b.socket.closed !== null, "close");
    expect(b.socket.closed?.code).toBe(CLOSE.protocol);
  });

  it("closes a connection that never sends open", async () => {
    const fx = await makeHost({ openTimeoutMs: 20 });
    const { socket } = await connectRoute1(fx);
    await until(() => socket.closed !== null, "close");
    expect(socket.closed?.code).toBe(CLOSE.protocol);
    expect(fx.host.attachedClients).toBe(0);
    await settle();
  });

  it("uses a room id derived from the workspace key, the runner and the session", async () => {
    const fx = await makeHost();
    const room = await fx.host.roomId(SESSION);
    expect(room).toMatch(/^[A-Za-z0-9_-]{16,}$/);
    expect(await fx.host.roomId("dev-other")).not.toBe(room);
    expect(RUNNER_ID).toBeTruthy();
  });
});
