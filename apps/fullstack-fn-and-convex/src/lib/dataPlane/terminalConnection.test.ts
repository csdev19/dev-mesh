import { generateSigningKeypair, generateWorkspaceKey } from "@dev-mesh/crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createFakeRunner, createManualScheduler, flush, until } from "../../test/fakeRunner";
import { RELAY_URL, TS_URL } from "../../test/directoryFixtures";
import type { WebCredentials } from "../web-keystore/credentials";
import { createAttachPlan, type AttachPlan } from "./attach";
import type { AttachRoute } from "./route";
import {
  backoffMs,
  createTerminalConnection,
  describeClose,
  STABLE_ATTACH_MS,
  type ConnectionState,
  type TerminalConnection,
} from "./terminalConnection";

const RUNNER_ID = "dev_runner";
const SESSION = "main";
const direct: AttachRoute = { kind: "tailscale_serve", url: TS_URL };
const relay: AttachRoute = { kind: "e2ee_relay", url: RELAY_URL };
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

interface World {
  plan: AttachPlan;
  runner: ReturnType<typeof createFakeRunner>;
  clock: ReturnType<typeof createManualScheduler>;
  output: string[];
  states: ConnectionState[];
  attached: boolean[];
  connection: TerminalConnection;
  start(routes?: readonly AttachRoute[]): void;
}

let owner: WebCredentials;
let runnerKeys: Awaited<ReturnType<typeof generateSigningKeypair>>;

beforeEach(async () => {
  const sign = await generateSigningKeypair();
  runnerKeys = await generateSigningKeypair();
  owner = {
    workspaceId: "ws_1",
    deviceId: "dev_browser",
    deviceToken: "t".repeat(32),
    workspaceKey: generateWorkspaceKey(),
    keyVersion: 1,
    convexUrl: "https://example-123.convex.cloud",
    role: "owner",
    deviceName: "Pixel",
    signPublicKey: sign.publicKey,
    signPrivateKey: sign.privateKey,
    exchangePrivateKey: "unused",
  };
});

async function makeWorld(
  over: { expectedRunnerKey?: string; routes?: readonly AttachRoute[] } = {},
): Promise<World> {
  const planResult = await createAttachPlan({
    credentials: owner,
    targetDeviceId: RUNNER_ID,
    sessionName: SESSION,
    runnerSignPublicKey: over.expectedRunnerKey ?? runnerKeys.publicKey,
  });
  if (planResult.error !== null) throw new Error(planResult.error.message);
  const plan = planResult.data;
  const runner = createFakeRunner({
    runnerSignPublicKey: runnerKeys.publicKey,
    runnerSignPrivateKey: runnerKeys.privateKey,
    owners: [{ deviceId: "dev_browser", signPublicKey: owner.signPublicKey!, role: "owner" }],
    workspaceId: "ws_1",
    targetDeviceId: RUNNER_ID,
    sessionName: SESSION,
  });
  const clock = createManualScheduler();
  const output: string[] = [];
  const states: ConnectionState[] = [];
  const attached: boolean[] = [];
  const connection = createTerminalConnection({
    plan,
    routes: over.routes ?? [direct, relay],
    createTransport: runner.createTransport,
    onOutput: (bytes) => output.push(decode(bytes)),
    onState: (state) => states.push(state),
    onAttached: ({ reconnect }) => attached.push(reconnect),
    initialSize: () => ({ cols: 80, rows: 24 }),
    scheduler: clock.scheduler,
    random: () => 0.5,
  });
  return {
    plan,
    runner,
    clock,
    output,
    states,
    attached,
    connection,
    start: () => connection.start(),
  };
}

describe("terminal connection over Route 1 (full handshake with an in-memory host)", () => {
  it("handshakes, announces its size, echoes data and resizes", async () => {
    const w = await makeWorld();
    w.start();
    await flush();
    expect(w.connection.state.phase).toBe("attached");
    expect(w.connection.state.route).toBe("tailscale_serve");
    expect(w.attached).toEqual([false]);

    // The host verified the ticket: pty purpose, this host, this session, <= 60 s.
    const link = w.runner.links[0]!;
    expect(link.failure).toBeNull();
    expect(link.ticket).toMatchObject({
      purpose: "pty",
      targetDeviceId: RUNNER_ID,
      name: SESSION,
      issuerDeviceId: "dev_browser",
    });
    expect(link.ticket!.expiresAt - link.ticket!.issuedAt).toBeLessThanOrEqual(60_000);

    // First frame after the handshake: the terminal size, on the pty stream.
    await until(() => link.received.length > 0);
    expect(w.runner.resizes()).toEqual([{ cols: 80, rows: 24 }]);
    expect(link.received[0]).toMatchObject({ channel: "pty", streamId: 1, type: "open" });

    expect(w.connection.send(new TextEncoder().encode("ls\n"))).toBe(true);
    await flush();
    expect(w.output).toEqual(["echo:ls\n"]);

    w.connection.resize(120, 40);
    await flush();
    expect(w.runner.resizes()).toEqual([
      { cols: 80, rows: 24 },
      { cols: 120, rows: 40 },
    ]);
  });

  it("shows host output as it arrives", async () => {
    const w = await makeWorld();
    w.start();
    await flush();
    await w.runner.output("hello");
    await flush();
    expect(w.output).toEqual(["hello"]);
  });

  it("does not send while not attached", async () => {
    const w = await makeWorld();
    expect(w.connection.send(new Uint8Array([1]))).toBe(false);
  });

  it("pings on the control stream while attached", async () => {
    const w = await makeWorld();
    w.start();
    await flush();
    await w.clock.advance(26_000);
    const link = w.runner.links[0]!;
    await until(() => link.received.some((f) => f.type === "ping"));
    const pings = link.received.filter((f) => f.type === "ping");
    expect(pings[0]!.streamId).toBe(0);
  });

  it("reconnects with backoff after a drop, resets the screen, and mints a fresh ticket", async () => {
    const w = await makeWorld();
    w.start();
    await flush();
    w.runner.dropAll();
    await flush();
    expect(w.connection.state.phase).toBe("reconnecting");
    expect(w.connection.state.message).toContain("tmux session is still running");
    expect(w.connection.state.nextRetryAt).toBeGreaterThan(w.clock.scheduler.now());

    // The link dropped right after attaching, so it counts as a failed cycle (1 s).
    await w.clock.advance(backoffMs(1, () => 0.5) + 10);
    expect(w.connection.state.phase).toBe("attached");
    expect(w.attached).toEqual([false, true]);
    expect(w.runner.links).toHaveLength(2);
    // A replayed ticket would be refused (single use): the second link was accepted.
    expect(w.runner.links[1]!.failure).toBeNull();
    expect(w.runner.links[1]!.ticket!.nonce).not.toBe(w.runner.links[0]!.ticket!.nonce);

    w.connection.send(new TextEncoder().encode("x"));
    await flush();
    expect(w.output.at(-1)).toBe("echo:x");
  });

  it("'Reconnect now' skips the backoff wait", async () => {
    const w = await makeWorld();
    w.start();
    await flush();
    w.runner.dropAll();
    await flush();
    w.connection.reconnectNow();
    await flush();
    expect(w.connection.state.phase).toBe("attached");
  });

  it("a forced reconnect drops a link that may be silently dead", async () => {
    const w = await makeWorld();
    w.start();
    await flush();
    w.connection.reconnectNow({ force: true });
    await flush();
    expect(w.connection.state.phase).toBe("reconnecting");
    await w.clock.advance(1_000);
    expect(w.connection.state.phase).toBe("attached");
  });

  it("detach closes the pipe, never reconnects, and sends nothing to end the tmux session", async () => {
    const w = await makeWorld();
    w.start();
    await flush();
    w.connection.detach();
    await w.clock.advance(60_000);
    expect(w.connection.state.phase).toBe("detached");
    expect(w.connection.state.message).toContain("keeps running");
    expect(w.runner.links).toHaveLength(1);
    expect(w.runner.links[0]!.closedByBrowser).not.toBeNull();
    expect(w.runner.links[0]!.received.some((f) => f.type === "close")).toBe(false);
    expect(w.connection.send(new Uint8Array([1]))).toBe(false);
  });

  it("a close frame from the host ends the session without reconnecting", async () => {
    const w = await makeWorld();
    w.start();
    await flush();
    await w.runner.endSession();
    await flush();
    await w.clock.advance(30_000);
    expect(w.connection.state.phase).toBe("ended");
    expect(w.runner.links).toHaveLength(1);
  });
});

describe("route fallback", () => {
  it("falls back cleanly to the relay when Route 1 is refused", async () => {
    const w = await makeWorld();
    w.runner.behavior.tailscale_serve = "refuse";
    w.start();
    await flush();
    expect(w.connection.state.phase).toBe("attached");
    expect(w.connection.state.route).toBe("e2ee_relay");
    expect(w.runner.links.map((l) => l.route)).toEqual(["tailscale_serve", "e2ee_relay"]);
    w.connection.send(new TextEncoder().encode("hi"));
    await flush();
    expect(w.output).toEqual(["echo:hi"]);
  });

  it("falls back when Route 1 hangs past its open timeout", async () => {
    const w = await makeWorld();
    w.runner.behavior.tailscale_serve = "hang";
    w.start();
    await flush();
    expect(w.connection.state.phase).toBe("connecting");
    await w.clock.advance(4_100);
    expect(w.connection.state.phase).toBe("attached");
    expect(w.connection.state.route).toBe("e2ee_relay");
  });

  it("goes straight to the relay on a reconnect shortly after Route 1 failed", async () => {
    const w = await makeWorld();
    w.runner.behavior.tailscale_serve = "refuse";
    w.start();
    await flush();
    w.runner.dropAll();
    await flush();
    await w.clock.advance(1_000);
    expect(w.connection.state.phase).toBe("attached");
    // Route 1 was not tried again inside its 60 s penalty window.
    expect(w.runner.links.map((l) => l.route)).toEqual([
      "tailscale_serve",
      "e2ee_relay",
      "e2ee_relay",
    ]);
  });

  it("retries Route 1 once its penalty window passed", async () => {
    const w = await makeWorld();
    w.runner.behavior.tailscale_serve = "refuse";
    w.start();
    await flush();
    expect(w.connection.state.route).toBe("e2ee_relay");
    w.runner.behavior.tailscale_serve = "ok";
    await w.clock.advance(61_000);
    w.runner.dropAll();
    await flush();
    await w.clock.advance(1_000);
    await until(() => w.connection.state.phase === "attached");
    expect(w.connection.state.route).toBe("tailscale_serve");
  });

  it("keeps retrying with backoff when every route fails, and says so", async () => {
    const w = await makeWorld();
    w.runner.behavior.tailscale_serve = "refuse";
    w.runner.behavior.e2ee_relay = "refuse";
    w.start();
    await flush();
    expect(w.connection.state.phase).toBe("reconnecting");
    expect(w.connection.state.message).toContain("Reconnecting");
    const before = w.runner.links.length;
    await w.clock.advance(5_000);
    expect(w.runner.links.length).toBeGreaterThan(before);
  });

  it("fails without retrying when there are no routes", async () => {
    const w = await makeWorld({ routes: [] });
    w.start();
    await flush();
    expect(w.connection.state.phase).toBe("failed");
  });
});

describe("identity failures are fatal", () => {
  it("refuses a host whose key differs from the expected one, and does not retry", async () => {
    const other = await generateSigningKeypair();
    const w = await makeWorld({ expectedRunnerKey: other.publicKey });
    w.start();
    await flush();
    await w.clock.advance(60_000);
    expect(w.connection.state.phase).toBe("failed");
    expect(w.connection.state.message).toMatch(/identity/i);
    expect(w.runner.links).toHaveLength(1);
  });

  it("treats a 4401 close from the host as fatal", async () => {
    const w = await makeWorld();
    w.runner.behavior.tailscale_serve = "ok";
    // A host that does not list this browser as an owner rejects the ticket.
    const stranger = await generateSigningKeypair();
    const rogue = createFakeRunner({
      runnerSignPublicKey: runnerKeys.publicKey,
      runnerSignPrivateKey: runnerKeys.privateKey,
      owners: [{ deviceId: "dev_browser", signPublicKey: stranger.publicKey, role: "owner" }],
      workspaceId: "ws_1",
      targetDeviceId: RUNNER_ID,
      sessionName: SESSION,
    });
    const states: ConnectionState[] = [];
    const connection = createTerminalConnection({
      plan: w.plan,
      routes: [direct],
      createTransport: rogue.createTransport,
      onOutput: () => undefined,
      onState: (s) => states.push(s),
      initialSize: () => ({ cols: 80, rows: 24 }),
      scheduler: w.clock.scheduler,
    });
    connection.start();
    await flush();
    await w.clock.advance(60_000);
    expect(connection.state.phase).toBe("failed");
    expect(rogue.links).toHaveLength(1);
  });
});

describe("host rejections after the handshake", () => {
  async function attachedWorld() {
    const w = await makeWorld();
    w.start();
    await flush();
    expect(w.connection.state.phase).toBe("attached");
    return w;
  }

  it.each([
    [4403, /policy does not allow/],
    [4400, /protocol/],
    [4404, /ended or no longer exists/],
  ])("treats a %i close as terminal and never reconnects", async (code, message) => {
    const w = await attachedWorld();
    w.runner.dropAll(code);
    await flush();
    await w.clock.advance(600_000);
    expect(w.connection.state.phase).toBe("failed");
    expect(w.connection.state.message).toMatch(message);
    expect(w.runner.links).toHaveLength(1);
  });

  it("backs off exponentially when the host keeps closing right after attach", async () => {
    const w = await attachedWorld();
    const delays: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      w.runner.dropAll();
      await flush();
      const retryAt = w.connection.state.nextRetryAt!;
      delays.push(retryAt - w.clock.scheduler.now());
      await w.clock.advance(retryAt - w.clock.scheduler.now());
      expect(w.connection.state.phase).toBe("attached");
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 10_000]);
    // One ticket per cycle, not one per half second.
    expect(w.runner.links).toHaveLength(6);
  });

  it("starts the backoff over only after the link stayed attached for the stable period", async () => {
    const w = await attachedWorld();
    w.runner.dropAll();
    await flush();
    await w.clock.advance(1_000);
    expect(w.connection.state.phase).toBe("attached");
    await w.clock.advance(STABLE_ATTACH_MS + 1_000);
    w.runner.dropAll();
    await flush();
    expect(w.connection.state.nextRetryAt! - w.clock.scheduler.now()).toBe(500);
  });

  it("waits at least 15 s after 4503 (host at its client limit) and tries only one route", async () => {
    const w = await attachedWorld();
    w.runner.dropAll(4503);
    await flush();
    expect(w.connection.state.phase).toBe("reconnecting");
    expect(w.connection.state.message).toMatch(/client limit/);
    expect(w.connection.state.nextRetryAt! - w.clock.scheduler.now()).toBeGreaterThanOrEqual(
      15_000,
    );
    await w.clock.advance(14_000);
    expect(w.runner.links).toHaveLength(1);
    await w.clock.advance(2_000);
    expect(w.connection.state.phase).toBe("attached");
    expect(w.runner.links).toHaveLength(2);
  });

  it("waits at least 60 s after 4429 (rate limited)", async () => {
    const w = await attachedWorld();
    w.runner.dropAll(4429);
    await flush();
    expect(w.connection.state.nextRetryAt! - w.clock.scheduler.now()).toBeGreaterThanOrEqual(
      60_000,
    );
    await w.clock.advance(59_000);
    expect(w.runner.links).toHaveLength(1);
    await w.clock.advance(2_000);
    expect(w.connection.state.phase).toBe("attached");
  });
});

describe("helpers", () => {
  it("backoff grows and is capped", () => {
    const half = () => 0.5;
    expect(backoffMs(0, half)).toBe(500);
    expect(backoffMs(1, half)).toBe(1_000);
    expect(backoffMs(2, half)).toBe(2_000);
    expect(backoffMs(10, half)).toBe(10_000);
    expect(backoffMs(0, () => 0)).toBe(375);
    expect(backoffMs(0, () => 1)).toBe(625);
  });

  it("describes relay close codes in plain words", () => {
    expect(describeClose(4401, "")).toMatch(/unauthorized/);
    expect(describeClose(4409, "")).toMatch(/busy/);
    expect(describeClose(1006, "")).toBe("The connection dropped.");
  });
});
