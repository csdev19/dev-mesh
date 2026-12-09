// @vitest-environment edge-runtime
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { newBackend, type Backend } from "./support/backend";
import {
  auth,
  createWorkspace,
  hex,
  pairDevice,
  sealedPayload,
  type Ctx,
} from "./support/fixtures";

let t: Backend;
let owner: Ctx;
let runner: Ctx;
let guest: Ctx;

const sample = { cpuPct: 40, memPct: 50, activeRuns: 0 };

beforeEach(async () => {
  vi.useFakeTimers();
  t = newBackend();
  owner = await createWorkspace(t);
  runner = await pairDevice(t, owner, "runner", "r");
  guest = await pairDevice(t, owner, "guest", "g");
});

afterEach(() => {
  vi.useRealTimers();
});

const telemetry = (who: Ctx, value: Record<string, unknown> = sample) =>
  t.mutation(api.devices.updateTelemetry, {
    ...auth(who),
    telemetry: { ...sample, ...value } as never,
  });

async function stored(who: Ctx) {
  return t.run(async (ctx) => {
    const id = ctx.db.normalizeId("devices", who.deviceId);
    return id === null ? null : await ctx.db.get(id);
  });
}

describe("devices.updateTelemetry", () => {
  it("rejects a guest with UNAUTHORIZED but still lets it use the inbox", async () => {
    expect(await telemetry(guest)).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });
    expect((await stored(guest))?.telemetry).toBeUndefined();
    const sent = await t.mutation(api.inboxItems.send, { ...auth(guest), ...sealedPayload() });
    expect(sent.error).toBeNull();
  });

  it("lets owner and runner write their own snapshot", async () => {
    expect((await telemetry(owner)).data).toEqual({ updated: true });
    expect(
      (await telemetry(runner, { gpu: { utilPct: 12 }, tailscaleHost: "box.ts.net" })).data,
    ).toEqual({
      updated: true,
    });
    const row = await stored(runner);
    expect(row?.telemetry).toMatchObject({
      cpuPct: 40,
      gpuAvailable: true,
      gpuUtilPct: 12,
      activeRuns: 0,
    });
    expect(row?.tailscaleHost).toBe("box.ts.net");
    // The other devices' rows are untouched.
    expect((await stored(owner))?.telemetry?.gpuAvailable).toBe(false);
    expect((await stored(guest))?.telemetry).toBeUndefined();
  });

  it("answers DEVICE_REVOKED for a revoked device and writes nothing", async () => {
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: runner.deviceId });
    expect(await telemetry(runner)).toMatchObject({
      data: null,
      error: { code: "DEVICE_REVOKED" },
    });
    expect((await stored(runner))?.telemetry).toBeUndefined();
  });

  it("enforces the 25 s minimum interval, then skips unchanged samples until 120 s", async () => {
    expect((await telemetry(runner)).data).toEqual({ updated: true });
    const firstAt = (await stored(runner))?.telemetry?.updatedAt;

    // A big change inside the interval is still throttled.
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await telemetry(runner, { cpuPct: 95 })).data).toEqual({ updated: false });
    expect((await stored(runner))?.telemetry?.updatedAt).toBe(firstAt);

    // Past the interval, a 2% move is skipped...
    await vi.advanceTimersByTimeAsync(16_000);
    expect((await telemetry(runner, { cpuPct: 42 })).data).toEqual({ updated: false });
    // ...a 5% move or new activeRuns is written.
    expect((await telemetry(runner, { cpuPct: 46 })).data).toEqual({ updated: true });
    await vi.advanceTimersByTimeAsync(26_000);
    expect((await telemetry(runner, { cpuPct: 46, activeRuns: 1 })).data).toEqual({
      updated: true,
    });

    // Unchanged samples refresh only after 120 s.
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await telemetry(runner, { cpuPct: 46, activeRuns: 1 })).data).toEqual({
      updated: false,
    });
    await vi.advanceTimersByTimeAsync(61_000);
    expect((await telemetry(runner, { cpuPct: 46, activeRuns: 1 })).data).toEqual({
      updated: true,
    });
  });

  it("rejects out-of-range values", async () => {
    for (const bad of [
      { cpuPct: -1 },
      { cpuPct: 101 },
      { memPct: Number.NaN },
      { activeRuns: 1.5 },
      { activeRuns: -1 },
      { activeRuns: 1_000_000 },
      { gpu: { utilPct: 200 } },
      { tailscaleHost: "" },
    ]) {
      const result = await telemetry(owner, bad);
      expect(result.error?.code, JSON.stringify(bad)).toBe("INVALID_ARGUMENT");
    }
    expect((await stored(owner))?.telemetry).toBeUndefined();
  });

  it("exposes the snapshot through devices.list", async () => {
    await telemetry(runner);
    const listed = await t.query(api.devices.list, auth(guest));
    const row = listed.data?.find((d) => d.id === runner.deviceId);
    expect(row?.telemetry).toMatchObject({ cpuPct: 40, memPct: 50 });
  });
});

describe("presence", () => {
  const beat = (who: Ctx, sessionId = "main", interval = 10_000) =>
    t.mutation(api.presence.heartbeat, { ...auth(who), sessionId, interval });

  it("lists every device of the workspace room, online and offline", async () => {
    expect((await beat(owner)).error).toBeNull();
    expect((await beat(guest)).error).toBeNull();
    const listed = await t.query(api.presence.list, auth(runner));
    expect(listed.error).toBeNull();
    const byId = new Map(listed.data?.map((e) => [e.deviceId, e]));
    expect(byId.get(owner.deviceId)?.online).toBe(true);
    expect(byId.get(guest.deviceId)?.online).toBe(true);
    expect(byId.has(runner.deviceId)).toBe(false);

    const onlineOnly = await t.query(api.presence.list, { ...auth(runner), onlineOnly: true });
    expect(onlineOnly.data).toHaveLength(2);
  });

  it("marks a device offline after a graceful disconnect", async () => {
    const { data } = await beat(runner);
    expect(data?.sessionToken).toEqual(expect.any(String));
    const out = await t.mutation(api.presence.disconnect, {
      ...auth(runner),
      sessionToken: data?.sessionToken ?? "",
    });
    expect(out).toEqual({ data: null, error: null });
    const entry = (await t.query(api.presence.list, auth(owner))).data?.find(
      (e) => e.deviceId === runner.deviceId,
    );
    expect(entry?.online).toBe(false);
  });

  it("scopes rooms to the workspace: another workspace sees nothing", async () => {
    await beat(owner);
    const other = await createWorkspace(t, "b");
    await beat(other);

    const theirs = await t.query(api.presence.list, auth(other));
    expect(theirs.data?.map((e) => e.deviceId)).toEqual([other.deviceId]);

    // A token from workspace A is useless against workspace B's room, and vice versa.
    const crossed = await t.query(api.presence.list, {
      workspaceId: other.workspaceId,
      tokenHash: owner.tokenHash,
    });
    expect(crossed).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });
    const crossedBeat = await t.mutation(api.presence.heartbeat, {
      workspaceId: other.workspaceId,
      tokenHash: owner.tokenHash,
      sessionId: "main",
    });
    expect(crossedBeat).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });
    const crossedDisc = await t.mutation(api.presence.disconnect, {
      workspaceId: other.workspaceId,
      tokenHash: owner.tokenHash,
      sessionToken: "x",
    });
    expect(crossedDisc).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });
  });

  it("lets two devices reuse the same sessionId without colliding", async () => {
    expect((await beat(owner, "tab-1")).error).toBeNull();
    expect((await beat(guest, "tab-1")).error).toBeNull();
  });

  it("rejects a revoked device everywhere and hides it from the listing", async () => {
    await beat(runner);
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: runner.deviceId });
    const results = [
      await beat(runner),
      await t.query(api.presence.list, auth(runner)),
      await t.mutation(api.presence.disconnect, { ...auth(runner), sessionToken: "x" }),
    ];
    for (const result of results) {
      expect(result).toMatchObject({ data: null, error: { code: "DEVICE_REVOKED" } });
    }
    const listed = await t.query(api.presence.list, auth(owner));
    expect(listed.data?.some((e) => e.deviceId === runner.deviceId)).toBe(false);
  });

  it("rejects bad credentials, session ids and intervals", async () => {
    const stranger = { workspaceId: owner.workspaceId, tokenHash: hex("nobody") };
    expect(
      await t.mutation(api.presence.heartbeat, { ...stranger, sessionId: "main" }),
    ).toMatchObject({
      error: { code: "UNAUTHORIZED" },
    });
    for (const args of [
      { sessionId: "" },
      { sessionId: "a b" },
      { sessionId: "main", interval: 10 },
      { sessionId: "main", interval: 1e9 },
    ]) {
      const result = await t.mutation(api.presence.heartbeat, { ...auth(owner), ...args });
      expect(result.error?.code, JSON.stringify(args)).toBe("INVALID_ARGUMENT");
    }
  });

  it("rate limits heartbeat floods per device", async () => {
    let limited = 0;
    for (let i = 0; i < 65; i++) {
      const result = await beat(guest, "main");
      if (result.error?.code === "RATE_LIMITED") limited++;
    }
    expect(limited).toBeGreaterThan(0);
    expect((await beat(owner)).error).toBeNull();
  });
});
