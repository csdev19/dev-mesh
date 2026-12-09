// @vitest-environment edge-runtime
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { newBackend, type Backend } from "./support/backend";
import { auth, createWorkspace, pairDevice, type Ctx } from "./support/fixtures";

let t: Backend;
let owner: Ctx;
let runner: Ctx;
let otherRunner: Ctx;
let guest: Ctx;

beforeEach(async () => {
  vi.useFakeTimers();
  t = newBackend();
  owner = await createWorkspace(t);
  runner = await pairDevice(t, owner, "runner", "r1");
  otherRunner = await pairDevice(t, owner, "runner", "r2");
  guest = await pairDevice(t, owner, "guest", "g");
});

afterEach(() => {
  vi.useRealTimers();
});

const TS = "wss://box.tail1234.ts.net/pty/main";
const RELAY = "wss://relay.example.com/";

const session = (name = "main", overrides: Record<string, unknown> = {}) => ({
  tmuxName: name,
  windows: 2,
  attachedClients: 0,
  transport: "tailscale_serve" as const,
  endpointUrl: TS,
  ...overrides,
});

const preview = (localPort = 3000, overrides: Record<string, unknown> = {}) => ({
  localPort,
  label: "web app",
  projectTag: "dev-mesh",
  transport: "tailscale_serve" as const,
  httpsUrl: "https://box.tail1234.ts.net/app",
  ...overrides,
});

const replaceSessions = (who: Ctx, sessions: unknown[]) =>
  t.mutation(api.sessions.replaceForDevice, { ...auth(who), sessions: sessions as never });
const listSessions = (who: Ctx, extra: Record<string, unknown> = {}) =>
  t.query(api.sessions.list, { ...auth(who), ...extra });
const upsertPreview = (who: Ctx, p: unknown) =>
  t.mutation(api.previews.upsert, { ...auth(who), preview: p as never });
const replacePreviews = (who: Ctx, previews: unknown[]) =>
  t.mutation(api.previews.replaceForDevice, { ...auth(who), previews: previews as never });
const listPreviews = (who: Ctx, extra: Record<string, unknown> = {}) =>
  t.query(api.previews.list, { ...auth(who), ...extra });

const invalid = { data: null, error: { code: "INVALID_ARGUMENT" } };

describe("sessions.replaceForDevice", () => {
  it("publishes the caller's snapshot and lets every device read it, guests included", async () => {
    const result = await replaceSessions(runner, [
      session("main"),
      session("logs", { windows: 1 }),
    ]);
    expect(result).toEqual({ data: { count: 2, removed: 0 }, error: null });
    for (const reader of [owner, runner, otherRunner, guest]) {
      const listed = await listSessions(reader);
      expect(listed.error).toBeNull();
      expect(listed.data?.map((s) => s.tmuxName)).toEqual(["logs", "main"]);
      expect(listed.data?.every((s) => s.deviceId === runner.deviceId)).toBe(true);
    }
  });

  it("replaces the directory: stale rows removed, changed rows patched, others kept", async () => {
    await replaceSessions(runner, [session("a"), session("b"), session("c")]);
    vi.advanceTimersByTime(40_000);
    const result = await replaceSessions(runner, [
      session("b", { attachedClients: 3 }),
      session("d"),
    ]);
    expect(result.data).toEqual({ count: 2, removed: 2 });
    const listed = (await listSessions(owner)).data ?? [];
    expect(listed.map((s) => [s.tmuxName, s.attachedClients])).toEqual([
      ["b", 3],
      ["d", 0],
    ]);
  });

  it("clears the directory with an empty snapshot and with clearForDevice", async () => {
    await replaceSessions(runner, [session("a")]);
    expect((await replaceSessions(runner, [])).data).toEqual({ count: 0, removed: 1 });
    await replaceSessions(runner, [session("a")]);
    const cleared = await t.mutation(api.sessions.clearForDevice, auth(runner));
    expect(cleared.data).toEqual({ removed: 1 });
    expect((await listSessions(owner)).data).toEqual([]);
  });

  it("does not rewrite an unchanged row within 30 s but refreshes it afterwards", async () => {
    await replaceSessions(runner, [session("a")]);
    const first = (await listSessions(owner)).data?.[0]?.updatedAt;
    vi.advanceTimersByTime(10_000);
    await replaceSessions(runner, [session("a")]);
    expect((await listSessions(owner)).data?.[0]?.updatedAt).toBe(first);
    vi.advanceTimersByTime(25_000);
    await replaceSessions(runner, [session("a")]);
    expect((await listSessions(owner)).data?.[0]?.updatedAt).toBeGreaterThan(first as number);
  });

  it("only ever writes the caller's own rows and leaves other devices untouched", async () => {
    await replaceSessions(runner, [session("shared")]);
    await replaceSessions(otherRunner, [
      session("shared", { endpointUrl: "wss://o.tail1.ts.net/x" }),
    ]);
    await replaceSessions(otherRunner, []);
    const listed = (await listSessions(owner)).data ?? [];
    expect(listed.map((s) => s.deviceId)).toEqual([runner.deviceId]);
    // Extra arguments naming a device are rejected by the Convex validators.
    await expect(
      t.mutation(api.sessions.replaceForDevice, {
        ...auth(otherRunner),
        sessions: [],
        deviceId: runner.deviceId,
      } as never),
    ).rejects.toThrow();
  });

  it("refuses a guest, a revoked device and a bad token", async () => {
    expect(await replaceSessions(guest, [session()])).toMatchObject({
      data: null,
      error: { code: "UNAUTHORIZED" },
    });
    expect((await listSessions(owner)).data).toEqual([]);
    expect(
      await t.mutation(api.sessions.replaceForDevice, {
        ...auth({ ...runner, tokenHash: "0".repeat(64) }),
        sessions: [],
      }),
    ).toMatchObject({ error: { code: "UNAUTHORIZED" } });
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: runner.deviceId });
    expect(await replaceSessions(runner, [])).toMatchObject({ error: { code: "DEVICE_REVOKED" } });
  });

  it("enforces name charset, counters, duplicates and the 64 session cap", async () => {
    for (const name of ["", "has space", "semi;colon", "a/b", "x".repeat(65), "née"]) {
      expect(await replaceSessions(runner, [session(name)])).toMatchObject(invalid);
    }
    for (const bad of [
      { windows: 0 },
      { windows: 1.5 },
      { windows: 1001 },
      { attachedClients: -1 },
      { attachedClients: 1001 },
    ]) {
      expect(await replaceSessions(runner, [session("a", bad)])).toMatchObject(invalid);
    }
    expect(await replaceSessions(runner, [session("a"), session("a")])).toMatchObject(invalid);
    const many = Array.from({ length: 65 }, (_, i) => session(`s${i}`));
    expect(await replaceSessions(runner, many)).toMatchObject(invalid);
    expect((await replaceSessions(runner, many.slice(0, 64))).error).toBeNull();
    for (const name of ["a.b", "a:b", "A_b-1"]) {
      expect((await replaceSessions(runner, [session(name)])).error).toBeNull();
    }
  });

  it("validates endpoint URLs per transport", async () => {
    const badUrls: [string, string][] = [
      ["tailscale_serve", "https://box.tail1234.ts.net/pty"],
      ["tailscale_serve", "ws://box.tail1234.ts.net/pty"],
      ["tailscale_serve", "wss://evil.example.com/pty"],
      ["tailscale_serve", "wss://ts.net/pty"],
      ["tailscale_serve", "wss://.ts.net/pty"],
      ["tailscale_serve", "wss://box.ts.net.evil.com/pty"],
      ["tailscale_serve", "wss://user:pw@box.tail1234.ts.net/pty"],
      ["tailscale_serve", "wss://box.tail1234.ts.net/pty?token=abc"],
      ["tailscale_serve", "wss://box.tail1234.ts.net/pty#frag"],
      ["tailscale_serve", "wss://box.tail1234.ts.net/pty?"],
      ["tailscale_serve", "wss://box.tail1234.ts.net/a b"],
      ["tailscale_serve", "wss://box.tail1234.ts.net/p\u0000ty"],
      ["tailscale_serve", "wss://box.tail1234.ts.net\\@evil.com/pty"],
      ["tailscale_serve", "wss://box.tail1234.ts.net/%2e%2e/x"],
      ["tailscale_serve", "wss://box.tail1234.ts.net/a/../x"],
      ["e2ee_relay", "https://relay.example.com/"],
      ["e2ee_relay", "wss://relay.example.com/?secret=k"],
      ["e2ee_relay", "wss://relay.example.com/?"],
      ["e2ee_relay", "wss://relay.example.com/#frag"],
      ["e2ee_relay", "wss://u@relay.example.com/"],
      ["e2ee_relay", "wss://localhost/"],
      ["e2ee_relay", "wss://10.0.0.5/"],
      ["e2ee_relay", "wss://[::1]/"],
      ["e2ee_relay", "wss://intranet/"],
      // A room id is derived from the workspace key and must never be published.
      ["e2ee_relay", "wss://relay.example.com/rooms/Zm9vYmFyYmF6"],
      ["e2ee_relay", "wss://relay.example.com/rooms/abc?secret=k"],
      ["e2ee_relay", "wss://relay.example.com/rooms"],
      ["e2ee_relay", "wss://relay.example.com/Rooms/abc"],
      ["e2ee_relay", "wss://relay.example.com/base/rooms/abc"],
      ["e2ee_relay", "wss://relay.example.com//rooms//abc"],
      ["e2ee_relay", `wss://relay.example.com/${"a".repeat(600)}`],
    ];
    for (const [transport, endpointUrl] of badUrls) {
      const result = await replaceSessions(runner, [session("a", { transport, endpointUrl })]);
      expect(result, `${transport} ${endpointUrl}`).toMatchObject(invalid);
    }
    expect(
      (
        await replaceSessions(runner, [
          session("a"),
          session("b", { transport: "e2ee_relay", endpointUrl: RELAY }),
        ])
      ).error,
    ).toBeNull();
    // The bare host and a base path (relay behind a prefix) are fine.
    for (const endpointUrl of ["wss://relay.example.com", "wss://relay.example.com/relay-v1"]) {
      const ok = await replaceSessions(runner, [
        session("b", { transport: "e2ee_relay", endpointUrl }),
      ]);
      expect(ok.error, endpointUrl).toBeNull();
    }
    await replaceSessions(runner, [
      session("a"),
      session("b", { transport: "e2ee_relay", endpointUrl: RELAY }),
    ]);
    expect((await listSessions(owner)).data?.map((s) => s.transport)).toEqual([
      "tailscale_serve",
      "e2ee_relay",
    ]);
  });

  it("rate limits publishes per device without blocking other devices", async () => {
    let limited = 0;
    for (let i = 0; i < 70; i++) {
      const result = await replaceSessions(runner, [session("a", { windows: (i % 5) + 1 })]);
      if (result.error?.code === "RATE_LIMITED") limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
    expect((await replaceSessions(otherRunner, [session("a")])).error).toBeNull();
  });
});

describe("sessions.list", () => {
  it("hides stale rows unless includeStale and refreshes them on republish", async () => {
    await replaceSessions(runner, [session("a")]);
    vi.advanceTimersByTime(2 * 60_000 + 1);
    expect((await listSessions(owner)).data).toEqual([]);
    expect((await listSessions(owner, { includeStale: true })).data).toHaveLength(1);
    await replaceSessions(runner, [session("a")]);
    expect((await listSessions(owner)).data).toHaveLength(1);
  });

  it("isolates workspaces and answers a missing and a foreign deviceId identically", async () => {
    await replaceSessions(runner, [session("a")]);
    const other = await createWorkspace(t, "b");
    expect((await listSessions(other)).data).toEqual([]);
    const foreign = await listSessions(other, { deviceId: runner.deviceId });
    const missing = await listSessions(other, { deviceId: "nope" });
    expect(foreign).toEqual(missing);
    expect(foreign).toMatchObject(invalid);
    // A workspace id of another workspace never authenticates.
    expect(
      await t.query(api.sessions.list, {
        workspaceId: other.workspaceId,
        tokenHash: runner.tokenHash,
      }),
    ).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });
    expect((await listSessions(owner, { deviceId: runner.deviceId })).data).toHaveLength(1);
  });

  it("rejects revoked readers", async () => {
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: guest.deviceId });
    expect(await listSessions(guest)).toMatchObject({ error: { code: "DEVICE_REVOKED" } });
  });

  it("removes a revoked device's rows and hides rows of devices revoked another way", async () => {
    await replaceSessions(runner, [session("a")]);
    await replaceSessions(otherRunner, [session("b")]);
    await upsertPreview(runner, preview());
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: runner.deviceId });
    const rows = await t.run(async (ctx) => ({
      sessions: await ctx.db.query("sessions").collect(),
      previews: await ctx.db.query("previews").collect(),
    }));
    expect(rows.sessions.map((r) => r.tmuxName)).toEqual(["b"]);
    expect(rows.previews).toEqual([]);

    // A revocation that bypasses devices.revoke is still filtered at read time.
    await t.run(async (ctx) => {
      const id = ctx.db.normalizeId("devices", otherRunner.deviceId);
      if (id !== null) await ctx.db.patch(id, { revokedAt: Date.now() });
    });
    expect((await listSessions(owner, { includeStale: true })).data).toEqual([]);
  });
});

describe("previews", () => {
  it("upserts one preview per port, idempotently, and any device can list it", async () => {
    const first = await upsertPreview(runner, preview(3000));
    expect(first.error).toBeNull();
    expect(first.data).toMatchObject({
      deviceId: runner.deviceId,
      localPort: 3000,
      active: true,
      label: "web app",
      projectTag: "dev-mesh",
    });
    await upsertPreview(runner, preview(3000, { label: "renamed" }));
    await upsertPreview(runner, preview(5173, { projectTag: undefined }));
    for (const reader of [owner, otherRunner, guest]) {
      const listed = (await listPreviews(reader)).data ?? [];
      expect(listed.map((p) => [p.localPort, p.label])).toEqual([
        [3000, "renamed"],
        [5173, "web app"],
      ]);
    }
    expect((await listPreviews(owner)).data?.[1]).not.toHaveProperty("projectTag");
  });

  it("deactivates only the caller's own preview and hides it by default", async () => {
    await upsertPreview(runner, preview(3000));
    await upsertPreview(otherRunner, preview(3000));
    const result = await t.mutation(api.previews.deactivate, { ...auth(runner), localPort: 3000 });
    expect(result.data).toMatchObject({ active: false, deviceId: runner.deviceId });
    expect((await listPreviews(owner)).data?.map((p) => p.deviceId)).toEqual([
      otherRunner.deviceId,
    ]);
    expect((await listPreviews(owner, { includeInactive: true })).data).toHaveLength(2);
    expect(
      await t.mutation(api.previews.deactivate, { ...auth(runner), localPort: 9999 }),
    ).toMatchObject(invalid);
    expect(
      await t.mutation(api.previews.deactivate, { ...auth(guest), localPort: 3000 }),
    ).toMatchObject({ error: { code: "UNAUTHORIZED" } });
    await upsertPreview(runner, preview(3000));
    expect((await listPreviews(owner)).data).toHaveLength(2);
  });

  it("refuses guests and has no way to name another device", async () => {
    expect(await upsertPreview(guest, preview())).toMatchObject({
      error: { code: "UNAUTHORIZED" },
    });
    expect(await replacePreviews(guest, [])).toMatchObject({ error: { code: "UNAUTHORIZED" } });
    await expect(
      t.mutation(api.previews.upsert, {
        ...auth(otherRunner),
        preview: preview(),
        deviceId: runner.deviceId,
      } as never),
    ).rejects.toThrow();
    expect((await listPreviews(owner, { includeInactive: true, includeStale: true })).data).toEqual(
      [],
    );
  });

  it("validates ports, labels, tags and URLs", async () => {
    const bads: Record<string, unknown>[] = [
      { localPort: 0 },
      { localPort: 65536 },
      { localPort: 80.5 },
      { label: "" },
      { label: "x".repeat(65) },
      { label: "evil‮gnp.exe" },
      { label: "line\nbreak" },
      { label: "esc\u001b[31m" },
      { projectTag: "" },
      { projectTag: "tag⁦" },
      { projectTag: "x".repeat(65) },
      { httpsUrl: "http://box.tail1234.ts.net/app" },
      { httpsUrl: "https://example.com/app" },
      { httpsUrl: "https://u:p@box.tail1234.ts.net/app" },
      { httpsUrl: "https://box.tail1234.ts.net/app?token=1" },
      { transport: "e2ee_relay", httpsUrl: "https://relay.example.com/" },
      { transport: "e2ee_relay", httpsUrl: "https://relay.example.com/r/abc?k=v" },
    ];
    for (const bad of bads) {
      expect(await upsertPreview(runner, preview(3000, bad)), JSON.stringify(bad)).toMatchObject(
        invalid,
      );
    }
    expect(
      (
        await upsertPreview(
          runner,
          preview(65535, { transport: "e2ee_relay", httpsUrl: "https://relay.example.com/r/abc" }),
        )
      ).error,
    ).toBeNull();
  });

  it("caps previews per device at 32 (CONFLICT on upsert, INVALID_ARGUMENT on a snapshot)", async () => {
    for (let port = 3000; port < 3032; port++) {
      expect((await upsertPreview(runner, preview(port))).error).toBeNull();
    }
    expect(await upsertPreview(runner, preview(4000))).toMatchObject({
      error: { code: "CONFLICT" },
    });
    expect(
      (await upsertPreview(runner, preview(3000, { label: "same port ok" }))).error,
    ).toBeNull();
    const snapshot = Array.from({ length: 33 }, (_, i) => preview(3000 + i));
    expect(await replacePreviews(otherRunner, snapshot)).toMatchObject(invalid);
    expect(await replacePreviews(otherRunner, [preview(1), preview(1)])).toMatchObject(invalid);
  });

  it("replaces the directory atomically and clears it", async () => {
    await replacePreviews(runner, [preview(3000), preview(3001), preview(3002)]);
    vi.advanceTimersByTime(40_000);
    const result = await replacePreviews(runner, [
      preview(3001, { label: "new" }),
      preview(3003, { active: false }),
    ]);
    expect(result.data).toEqual({ count: 2, removed: 2 });
    const all = (await listPreviews(owner, { includeInactive: true })).data ?? [];
    expect(all.map((p) => [p.localPort, p.label, p.active])).toEqual([
      [3001, "new", true],
      [3003, "web app", false],
    ]);
    // A failing snapshot changes nothing.
    expect(await replacePreviews(runner, [preview(1), preview(70000)])).toMatchObject(invalid);
    expect((await listPreviews(owner, { includeInactive: true })).data).toHaveLength(2);
    expect((await t.mutation(api.previews.clearForDevice, auth(runner))).data).toEqual({
      removed: 2,
    });
    expect((await listPreviews(owner, { includeInactive: true })).data).toEqual([]);
  });

  it("hides stale previews, isolates workspaces and rate limits writes", async () => {
    await upsertPreview(runner, preview(3000));
    vi.advanceTimersByTime(2 * 60_000 + 1);
    expect((await listPreviews(owner)).data).toEqual([]);
    expect((await listPreviews(owner, { includeStale: true })).data).toHaveLength(1);
    const other = await createWorkspace(t, "b");
    expect((await listPreviews(other, { includeStale: true })).data).toEqual([]);
    expect(await listPreviews(other, { deviceId: runner.deviceId })).toEqual(
      await listPreviews(other, { deviceId: "nope" }),
    );
    let limited = 0;
    for (let i = 0; i < 70; i++) {
      const result = await upsertPreview(runner, preview(3000, { label: `l${i}` }));
      if (result.error?.code === "RATE_LIMITED") limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
  });
});
