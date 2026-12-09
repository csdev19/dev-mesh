import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppError } from "@dev-mesh/application";
import type { DeviceAuth } from "@dev-mesh/domain/repositories";
import type { LocalCredentials, TelemetrySnapshot } from "@dev-mesh/domain/schemas";
import { startPresence, type PresencePort } from "../src/daemon/presence";
import { ConvexControlPlane } from "../src/transport/convexControlPlane";
import type { ConvexLike } from "../src/transport/convexClient";

// Token hashing is real WebCrypto, which takes an unpredictable number of real ticks
// under load; these tests drive fake time, so hash synchronously-enough instead.
vi.mock("@dev-mesh/crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@dev-mesh/crypto")>()),
  hashToken: async (token: string) => `hash-${token}`,
}));

const credentials = {
  workspaceId: "ws",
  deviceId: "dev",
  deviceToken: "token-token-token",
  role: "runner",
  keyVersion: 1,
} as unknown as LocalCredentials;

class FakePlane implements PresencePort {
  beats = 0;
  disconnects: string[] = [];
  writes: TelemetrySnapshot[] = [];
  heartbeatError: AppError | null = null;
  async heartbeat(_auth: DeviceAuth, _session: string, _interval: number) {
    this.beats += 1;
    return this.heartbeatError
      ? ({ data: null, error: this.heartbeatError } as never)
      : { data: { sessionToken: "tok" }, error: null };
  }
  async disconnectPresence(_auth: DeviceAuth, token: string) {
    this.disconnects.push(token);
    return { data: undefined, error: null };
  }
  async updateTelemetry(_auth: DeviceAuth, snapshot: TelemetrySnapshot) {
    this.writes.push(snapshot);
    return { data: undefined, error: null };
  }
}

let plane: FakePlane;
let cpu = 10;
const collector = { collect: async (activeRuns = 0) => ({ cpuPct: cpu, memPct: 30, activeRuns }) };

beforeEach(() => {
  // Real setImmediate/nextTick keep WebCrypto (token hashing) moving.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  plane = new FakePlane();
  cpu = 10;
});
afterEach(() => vi.useRealTimers());

const realTick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Starts presence and waits until the one-off token hash (real WebCrypto) has resolved. */
const start = (extra = {}) => {
  const handle = startPresence({
    plane,
    credentials,
    collector,
    firstTelemetryDelayMs: 0,
    ...extra,
  });
  return handle;
};
const hashed = async () => {
  await realTick();
};

/** Advances fake time in small steps, letting each telemetry write finish its real WebCrypto hash. */
const run = async (ms: number, step = 1_000) => {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - elapsed));
    await hashed();
  }
};

describe("startPresence", () => {
  it("beats immediately and then every interval, and disconnects with the session token on stop", async () => {
    const handle = start();
    await hashed();
    await vi.advanceTimersByTimeAsync(1);
    expect(plane.beats).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(plane.beats).toBe(2);
    await handle.stop();
    expect(plane.disconnects).toEqual(["tok"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(plane.beats).toBe(2);
  });

  it("throttles telemetry: a 2% CPU wobble writes nothing, a 120 s heartbeat or a 5-point move does", async () => {
    const handle = start();
    await hashed();
    await run(1);
    expect(plane.writes).toHaveLength(1);

    cpu = 12; // +2 points
    await run(30_000);
    expect(plane.writes).toHaveLength(1);

    cpu = 40; // +30 points
    await run(60_000);
    expect(plane.writes).toHaveLength(2);
    expect(plane.writes[1]?.cpuPct).toBe(40);

    cpu = 40; // unchanged: only the 120 s keepalive writes
    await run(100_000);
    expect(plane.writes).toHaveLength(2);
    await run(40_000);
    expect(plane.writes).toHaveLength(3);
    await handle.stop();
  });

  it("backs off while idle: far fewer samples than a fixed 30 s tick", async () => {
    let samples = 0;
    const counting = {
      collect: async () => {
        samples += 1;
        return { cpuPct: 10, memPct: 30, activeRuns: 0 };
      },
    };
    const handle = start({ collector: counting });
    await hashed();
    await run(600_000);
    await handle.stop();
    // 30, 45, 60, 60 ... (reset by each 120 s keepalive write) instead of 20 samples at 30 s.
    expect(samples).toBeLessThan(17);
    expect(samples).toBeGreaterThan(8);
  });

  it("never reports telemetry for a guest, but still heartbeats", async () => {
    const handle = start({ credentials: { ...credentials, role: "guest" } });
    await hashed();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(plane.beats).toBeGreaterThan(1);
    expect(plane.writes).toHaveLength(0);
    await handle.stop();
  });

  it("keeps going through transient errors and reports them, but stops for good when revoked", async () => {
    const errors: string[] = [];
    const handle = start({
      onError: (scope: string, e: { code?: string }) => errors.push(`${scope}:${e.code}`),
    });
    await hashed();
    plane.heartbeatError = { code: "RATE_LIMITED", message: "slow down" } as AppError;
    await vi.advanceTimersByTimeAsync(1);
    expect(errors).toEqual(["heartbeat:RATE_LIMITED"]);
    plane.heartbeatError = null;
    await vi.advanceTimersByTimeAsync(40_000);
    const beatsWhenHealthy = plane.beats;
    expect(beatsWhenHealthy).toBeGreaterThan(2);

    plane.heartbeatError = { code: "DEVICE_REVOKED", message: "revoked" } as AppError;
    await vi.advanceTimersByTimeAsync(20_000);
    const beatsAtRevoke = plane.beats;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(plane.beats).toBe(beatsAtRevoke);
    expect(errors.at(-1)).toBe("heartbeat:DEVICE_REVOKED");
    await handle.stop();
  });
});

describe("ConvexControlPlane telemetry mapping", () => {
  function recording() {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    const convex: ConvexLike = {
      query: async () => ({ data: null, error: null }),
      mutation: async (ref, args) => {
        calls.push({
          name: String(
            (ref as unknown as Record<symbol, string>)[
              Object.getOwnPropertySymbols(ref)[0] as symbol
            ],
          ),
          args,
        });
        return { data: { updated: true }, error: null };
      },
    };
    return { plane: new ConvexControlPlane(convex), calls };
  }
  const auth = { workspaceId: "w", tokenHash: "h" };

  it("sends gpu only when available (presence of gpu means available) and drops undefined fields", async () => {
    const { plane: p, calls } = recording();
    await p.updateTelemetry(auth, {
      cpuPct: 1,
      memPct: 2,
      activeRuns: 0,
      gpu: { available: false },
    });
    await p.updateTelemetry(auth, {
      cpuPct: 1,
      memPct: 2,
      activeRuns: 0,
      gpu: { available: true },
      tailscaleHost: "a.ts.net",
    });
    await p.updateTelemetry(auth, {
      cpuPct: 1,
      memPct: 2,
      activeRuns: 0,
      gpu: { available: true, utilPct: 9 },
    });
    expect(calls.map((c) => c.args.telemetry)).toEqual([
      { cpuPct: 1, memPct: 2, activeRuns: 0 },
      { cpuPct: 1, memPct: 2, activeRuns: 0, gpu: {}, tailscaleHost: "a.ts.net" },
      { cpuPct: 1, memPct: 2, activeRuns: 0, gpu: { utilPct: 9 } },
    ]);
  });
});
