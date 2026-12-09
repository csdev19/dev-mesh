import { getFunctionName } from "convex/server";
import { describe, expect, it } from "vitest";
import { createWebControlPlane, type ConvexLike } from "./controlPlane";

const auth = { workspaceId: "ws_1", tokenHash: "a".repeat(64) };

interface Call {
  readonly kind: "query" | "mutation";
  readonly name: string;
  readonly args: Record<string, unknown>;
}

function fakeConvex(respond: (call: Call) => unknown) {
  const calls: Call[] = [];
  const run = (kind: Call["kind"]) => async (ref: never, args: Record<string, unknown>) => {
    const call = { kind, name: getFunctionName(ref), args };
    calls.push(call);
    return respond(call);
  };
  const convex = { query: run("query"), mutation: run("mutation") } as unknown as ConvexLike;
  return { convex, calls };
}

const ok = (data: unknown) => ({ data, error: null });

const deviceRow = {
  id: "d1",
  workspaceId: "ws_1",
  name: "goodspeed",
  role: "runner",
  platform: "linux",
  capabilities: ["gpu"],
  signPublicKey: "pub",
  keyVersion: 1,
  createdAt: 1,
};

describe("pairing port", () => {
  it("opens a session with only the code hash", async () => {
    const { convex, calls } = fakeConvex(() => ok({ sessionId: "s1", expiresAt: 99 }));
    const result = await createWebControlPlane(convex).open(auth, { codeHash: "h".repeat(64) });
    expect(result).toEqual(ok({ sessionId: "s1", expiresAt: 99 }));
    expect(calls[0]).toMatchObject({ kind: "mutation", name: "pairingSessions:open" });
    expect(calls[0]!.args).toEqual({ ...auth, codeHash: "h".repeat(64) });
  });

  it("submits a request without auth and returns the owner identity", async () => {
    const owner = { deviceId: "o1", name: "goodspeed", signPublicKey: "pub" };
    const { convex, calls } = fakeConvex(() => ok({ sessionId: "s1", owner }));
    const device = {
      name: "Pixel",
      platform: "android" as const,
      capabilities: [],
      signPublicKey: "sp",
      exchangePublicKey: "xp",
      arch: undefined,
    };
    const result = await createWebControlPlane(convex).submitRequest({ codeHash: "h", device });
    expect(result.data).toEqual({ sessionId: "s1", owner });
    expect(calls[0]!.args).toEqual({
      codeHash: "h",
      device: {
        name: "Pixel",
        platform: "android",
        capabilities: [],
        signPublicKey: "sp",
        exchangePublicKey: "xp",
      },
    });
  });

  it("maps getPending, approve, cancel, getSession and ackClaim", async () => {
    const pending = {
      name: "Pixel",
      platform: "android",
      capabilities: [],
      signPublicKey: "sp",
      exchangePublicKey: "xp",
    };
    const { convex, calls } = fakeConvex((call) => {
      switch (call.name) {
        case "pairingSessions:getPending":
          return ok({ status: "pending", pendingDevice: pending });
        case "pairingSessions:approve":
          return ok({ deviceId: "d9" });
        case "pairingSessions:getSession":
          return ok({ sessionId: "s1", status: "approved", assignedRole: "guest" });
        default:
          return ok(null);
      }
    });
    const plane = createWebControlPlane(convex);
    expect((await plane.getPending(auth, "s1")).data).toEqual({
      status: "pending",
      pendingDevice: pending,
    });
    expect(
      (
        await plane.approve(auth, {
          sessionId: "s1",
          assignedRole: "guest",
          encryptedWorkspaceKey: "env",
          issuedTokenHash: "t",
        })
      ).data,
    ).toEqual({ deviceId: "d9" });
    expect((await plane.cancel(auth, "s1")).error).toBeNull();
    expect((await plane.getSession("s1", "h")).data).toMatchObject({ status: "approved" });
    expect((await plane.ackClaim("s1", "h")).error).toBeNull();
    expect(calls.map((c) => c.name)).toEqual([
      "pairingSessions:getPending",
      "pairingSessions:approve",
      "pairingSessions:cancel",
      "pairingSessions:getSession",
      "pairingSessions:ackClaim",
    ]);
    // The session poll of the joiner carries no device auth.
    expect(calls[3]!.args).toEqual({ sessionId: "s1", codeHash: "h" });
  });

  it("reports a pending record with missing keys as malformed", async () => {
    const { convex } = fakeConvex(() =>
      ok({
        status: "pending",
        pendingDevice: { name: "x", platform: "web", capabilities: [], signPublicKey: "p" },
      }),
    );
    const result = await createWebControlPlane(convex).getPending(auth, "s1");
    expect(result.error?.code).toBe("INVALID_ARGUMENT");
  });

  it("passes control-plane pairing errors through", async () => {
    const { convex } = fakeConvex(() => ({
      data: null,
      error: { code: "PAIRING_LOCKED", message: "locked" },
    }));
    const result = await createWebControlPlane(convex).submitRequest({
      codeHash: "h",
      device: {
        name: "x",
        platform: "web",
        capabilities: [],
        signPublicKey: "p",
        exchangePublicKey: "q",
      },
    });
    expect(result.error).toEqual({ code: "PAIRING_LOCKED", message: "locked" });
  });
});

describe("workspace store", () => {
  it("lists devices and validates each row", async () => {
    const { convex } = fakeConvex(() => ok([deviceRow]));
    expect((await createWebControlPlane(convex).listDevices(auth)).data).toEqual([deviceRow]);
    const bad = fakeConvex(() => ok([{ ...deviceRow, role: "root" }]));
    expect((await createWebControlPlane(bad.convex).listDevices(auth)).error?.code).toBe(
      "INVALID_ARGUMENT",
    );
  });

  it("revokes by device id", async () => {
    const { convex, calls } = fakeConvex(() => ok(null));
    await createWebControlPlane(convex).revokeDevice(auth, "d1");
    expect(calls[0]).toMatchObject({ name: "devices:revoke" });
    expect(calls[0]!.args).toEqual({ ...auth, deviceId: "d1" });
  });

  it("rotates to keyVersion + 1 and never seals to the caller", async () => {
    const { convex, calls } = fakeConvex((call) =>
      call.name === "workspaces:get"
        ? ok({ id: "ws_1", workspaceHash: "h", name: "w", keyVersion: 4, createdAt: 1 })
        : ok({ keyVersion: 5 }),
    );
    const plane = createWebControlPlane(convex, { selfDeviceId: "me" });
    const result = await plane.rotateWorkspaceKey(auth, [
      { deviceId: "me", encryptedWorkspaceKey: "self" },
      { deviceId: "d1", encryptedWorkspaceKey: "box" },
    ]);
    expect(result.data).toEqual({ keyVersion: 5 });
    expect(calls[1]!.name).toBe("devices:updateKeyVersion");
    expect(calls[1]!.args).toEqual({
      ...auth,
      keyVersion: 5,
      sealedKeys: [{ deviceId: "d1", encryptedWorkspaceKey: "box" }],
    });
  });

  it("reads a pending sealed key, or none", async () => {
    const some = fakeConvex(() => ok({ keyVersion: 3, encryptedWorkspaceKey: "env" }));
    expect((await createWebControlPlane(some.convex).getPendingWorkspaceKey(auth)).data).toEqual({
      keyVersion: 3,
      encryptedWorkspaceKey: "env",
    });
    const none = fakeConvex(() => ok(null));
    expect(await createWebControlPlane(none.convex).getPendingWorkspaceKey(auth)).toEqual({
      data: null,
      error: null,
    });
  });
});

describe("presence and live subscriptions", () => {
  it("sends a heartbeat and disconnects with the session token", async () => {
    const { convex, calls } = fakeConvex((call) =>
      call.name === "presence:heartbeat" ? ok({ sessionToken: "tok" }) : ok(null),
    );
    const plane = createWebControlPlane(convex);
    expect((await plane.heartbeat(auth, "tab-1", 10_000)).data).toEqual({ sessionToken: "tok" });
    expect(calls[0]!.args).toEqual({ ...auth, sessionId: "tab-1", interval: 10_000 });
    await plane.disconnectPresence(auth, "tok");
    expect(calls[1]).toMatchObject({ name: "presence:disconnect" });
  });

  function watchable() {
    const subscriptions: {
      name: string;
      args: Record<string, unknown>;
      next: (v: unknown) => void;
      fail: (e: Error) => void;
      closed: boolean;
    }[] = [];
    const convex: ConvexLike = {
      query: async () => ok(null),
      mutation: async () => ok(null),
      watch(ref, args, next, fail) {
        const sub = { name: getFunctionName(ref), args, next, fail, closed: false };
        subscriptions.push(sub);
        return () => {
          sub.closed = true;
        };
      },
    };
    return { convex, subscriptions };
  }

  it("delivers decoded presence updates and unsubscribes", () => {
    const { convex, subscriptions } = watchable();
    const seen: unknown[] = [];
    const stop = createWebControlPlane(convex).watchPresence(auth, (r) => seen.push(r));
    const sub = subscriptions[0]!;
    expect(sub.name).toBe("presence:list");
    sub.next(ok([{ deviceId: "d1", online: true, lastDisconnected: 0 }]));
    sub.next(ok([{ deviceId: 5 }]));
    expect(seen[0]).toEqual(ok([{ deviceId: "d1", online: true, lastDisconnected: 0 }]));
    expect(seen[1]).toMatchObject({ data: null, error: { code: "INVALID_ARGUMENT" } });
    stop();
    expect(sub.closed).toBe(true);
  });

  it("delivers devices with their telemetry", () => {
    const { convex, subscriptions } = watchable();
    const seen: { data: unknown }[] = [];
    createWebControlPlane(convex).watchDevices(auth, (r) => seen.push(r));
    const telemetry = { cpuPct: 12, memPct: 40, gpuAvailable: false, activeRuns: 0, updatedAt: 7 };
    subscriptions[0]!.next(
      ok([
        { ...deviceRow, telemetry },
        { ...deviceRow, id: "d2" },
      ]),
    );
    expect(seen[0]!.data).toEqual([
      { device: deviceRow, telemetry },
      { device: { ...deviceRow, id: "d2" } },
    ]);
  });

  it("delivers session and preview directory rows, dropping a malformed row on its own", () => {
    const { convex, subscriptions } = watchable();
    const plane = createWebControlPlane(convex);
    const sessions: { data: unknown }[] = [];
    const previews: { data: unknown }[] = [];
    plane.watchSessions(auth, (r) => sessions.push(r));
    plane.watchPreviews(auth, (r) => previews.push(r));
    expect(subscriptions.map((s) => s.name)).toEqual(["sessions:list", "previews:list"]);
    expect(subscriptions[0]!.args).toEqual(auth);

    const session = {
      id: "s1",
      deviceId: "d1",
      tmuxName: "main",
      windows: 2,
      attachedClients: 0,
      transport: "tailscale_serve",
      endpointUrl: "wss://h.tail1.ts.net/mesh-pty",
      updatedAt: 5,
    };
    subscriptions[0]!.next(ok([session, { ...session, id: "s2", transport: "carrier-pigeon" }]));
    expect(sessions[0]!.data).toEqual([session]);

    const preview = {
      id: "p1",
      deviceId: "d1",
      localPort: 3000,
      label: "app",
      transport: "e2ee_relay",
      httpsUrl: "https://relay.example.com/p/1",
      active: true,
      updatedAt: 5,
    };
    subscriptions[1]!.next(ok([preview, { id: "p2" }]));
    expect(previews[0]!.data).toEqual([preview]);
  });

  it("lists the directory with a one-shot query", async () => {
    const { convex, calls } = fakeConvex(() => ok([]));
    const plane = createWebControlPlane(convex);
    expect((await plane.listSessions(auth)).data).toEqual([]);
    expect((await plane.listPreviews(auth)).data).toEqual([]);
    expect(calls.map((c) => c.name)).toEqual(["sessions:list", "previews:list"]);
  });

  it("watches the inbox and the pending device with the right arguments", () => {
    const { convex, subscriptions } = watchable();
    const plane = createWebControlPlane(convex);
    plane.watchInbox(auth, { limit: 50 }, () => undefined);
    plane.watchPending(auth, "s1", () => undefined);
    expect(subscriptions.map((s) => s.name)).toEqual([
      "inboxItems:list",
      "pairingSessions:getPending",
    ]);
    expect(subscriptions[0]!.args).toEqual({ ...auth, limit: 50 });
    expect(subscriptions[1]!.args).toEqual({ ...auth, sessionId: "s1" });
  });

  it("surfaces a transport error to the listener", () => {
    const { convex, subscriptions } = watchable();
    const seen: unknown[] = [];
    createWebControlPlane(convex).watchPresence(auth, (r) => seen.push(r));
    subscriptions[0]!.fail(new Error("offline"));
    expect(seen[0]).toMatchObject({
      data: null,
      error: { message: expect.stringContaining("offline") },
    });
  });

  it("reports an error instead of throwing when the client cannot watch (HTTP)", () => {
    const http: ConvexLike = { query: async () => ok(null), mutation: async () => ok(null) };
    const seen: unknown[] = [];
    createWebControlPlane(http).watchPresence(auth, (r) => seen.push(r));
    expect(seen[0]).toMatchObject({ data: null, error: { code: "INVALID_ARGUMENT" } });
  });
});

describe("auth failures", () => {
  const failure = (code: string) => ({ data: null, error: { code, message: code } });

  it("reports DEVICE_REVOKED and UNAUTHORIZED to the session, and nothing else", async () => {
    const seen: string[] = [];
    let next = failure("DEVICE_REVOKED");
    const { convex } = fakeConvex(() => next);
    const plane = createWebControlPlane(convex, {
      onAuthFailure: (error) => seen.push(error.code),
    });

    expect((await plane.getWorkspace(auth)).error?.code).toBe("DEVICE_REVOKED");
    next = failure("UNAUTHORIZED");
    await plane.getWorkspace(auth);
    next = failure("CONFLICT");
    await plane.getWorkspace(auth);
    next = ok({
      id: "ws_1",
      workspaceHash: "h",
      name: "w",
      keyVersion: 1,
      createdAt: 1,
    }) as never;
    await plane.getWorkspace(auth);
    expect(seen).toEqual(["DEVICE_REVOKED", "UNAUTHORIZED"]);
  });

  it("still returns the result when the observer throws", async () => {
    const { convex } = fakeConvex(() => failure("UNAUTHORIZED"));
    const plane = createWebControlPlane(convex, {
      onAuthFailure: () => {
        throw new Error("boom");
      },
    });
    expect((await plane.getWorkspace(auth)).error?.code).toBe("UNAUTHORIZED");
  });

  it("reports a failure delivered by a live subscription", () => {
    const seen: string[] = [];
    const convex = {
      query: async () => null,
      mutation: async () => null,
      watch: (_ref: never, _args: unknown, onNext: (value: unknown) => void) => {
        onNext(failure("DEVICE_REVOKED"));
        return () => undefined;
      },
    } as unknown as ConvexLike;
    const plane = createWebControlPlane(convex, {
      onAuthFailure: (error) => seen.push(error.code),
    });
    const results: unknown[] = [];
    plane.watchDevices(auth, (result) => results.push(result));
    expect(seen).toEqual(["DEVICE_REVOKED"]);
    expect(results).toHaveLength(1);
  });
});
