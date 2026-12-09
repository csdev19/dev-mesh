// @vitest-environment edge-runtime
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { newBackend, type Backend } from "./support/backend";
import {
  approve,
  auth,
  createWorkspace,
  deviceInfo,
  hex,
  openAndJoin,
  type Ctx,
} from "./support/fixtures";

const MINUTE = 60_000;

let t: Backend;
let owner: Ctx;

beforeEach(async () => {
  vi.useFakeTimers();
  t = newBackend();
  owner = await createWorkspace(t);
});

afterEach(() => {
  vi.useRealTimers();
});

/** Advances the fake clock; convex-test measures due times with sub-ms float error, hence the slack. */
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms + 5);
  await t.finishInProgressScheduledFunctions();
}

/** Pairs a device with `role` and returns its credentials (as the issued token hash). */
async function pairDevice(role: "owner" | "runner" | "guest", label: string): Promise<Ctx> {
  const joined = await openAndJoin(t, owner, label);
  const approved = await approve(t, owner, joined, role);
  if (approved.error !== null) throw new Error(approved.error.message);
  return {
    workspaceId: owner.workspaceId,
    tokenHash: joined.tokenHash,
    deviceId: approved.data.deviceId,
  };
}

describe("authentication", () => {
  it("rejects missing or invalid credentials with UNAUTHORIZED and zero data", async () => {
    const cases = [
      { ...auth(owner), tokenHash: hex("not-a-device") },
      { ...auth(owner), tokenHash: "not-hex" },
      { ...auth(owner), tokenHash: "" },
      { workspaceId: "definitely-not-an-id", tokenHash: owner.tokenHash },
    ];
    for (const args of cases) {
      const result = await t.query(api.devices.list, args);
      expect(result.data).toBeNull();
      expect(result.error?.code).toBe("UNAUTHORIZED");
    }
  });

  it("rejects a valid token presented against another workspace", async () => {
    const other = await createWorkspace(t, "b");
    const result = await t.query(api.devices.list, {
      workspaceId: other.workspaceId,
      tokenHash: owner.tokenHash,
    });
    expect(result).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });
  });

  it("answers DEVICE_REVOKED immediately for a revoked device's old token", async () => {
    const runner = await pairDevice("runner", "r");
    expect((await t.query(api.devices.list, auth(runner))).error).toBeNull();

    const revoked = await t.mutation(api.devices.revoke, {
      ...auth(owner),
      deviceId: runner.deviceId,
    });
    expect(revoked.error).toBeNull();

    for (const result of [
      await t.query(api.devices.list, auth(runner)),
      await t.query(api.workspaces.get, auth(runner)),
    ]) {
      expect(result).toMatchObject({ data: null, error: { code: "DEVICE_REVOKED" } });
    }
  });

  it("never returns a tokenHash to any client", async () => {
    const guest = await pairDevice("guest", "g");
    const listed = await t.query(api.devices.list, auth(guest));
    const json = JSON.stringify(listed);
    expect(json).not.toContain("tokenHash");
    expect(json).not.toContain(owner.tokenHash);
    expect(json).not.toContain(guest.tokenHash);
    expect(listed.data).toHaveLength(2);
  });

  it("stores only hashes: no plaintext column holds a token or key", async () => {
    await pairDevice("runner", "r");
    const rows = await t.run(async (ctx) => ctx.db.query("devices").collect());
    for (const row of rows) expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("cannot revoke the last active owner, but can revoke a second owner", async () => {
    const refused = await t.mutation(api.devices.revoke, {
      ...auth(owner),
      deviceId: owner.deviceId,
    });
    expect(refused.error?.code).toBe("CONFLICT");

    const second = await pairDevice("owner", "o2");
    const ok = await t.mutation(api.devices.revoke, { ...auth(second), deviceId: owner.deviceId });
    expect(ok.error).toBeNull();
  });

  it("only owners can revoke", async () => {
    const runner = await pairDevice("runner", "r");
    const result = await t.mutation(api.devices.revoke, {
      ...auth(runner),
      deviceId: owner.deviceId,
    });
    expect(result.error?.code).toBe("UNAUTHORIZED");
  });
});

describe("workspaces.create", () => {
  it("bootstraps an owner device and stores the exchange key", async () => {
    const devices = await t.query(api.devices.list, auth(owner));
    expect(devices.data).toHaveLength(1);
    expect(devices.data?.[0]).toMatchObject({
      role: "owner",
      keyVersion: 1,
      exchangePublicKey: deviceInfo("x").exchangePublicKey,
    });
  });

  it("refuses duplicate workspace hashes and token hashes", async () => {
    const dupWorkspace = await t.mutation(api.workspaces.create, {
      workspaceHash: hex("workspace-a"),
      name: "dup",
      device: deviceInfo("d"),
      tokenHash: hex("another-token"),
    });
    expect(dupWorkspace.error?.code).toBe("CONFLICT");
    const dupToken = await t.mutation(api.workspaces.create, {
      workspaceHash: hex("workspace-new"),
      name: "dup",
      device: deviceInfo("d"),
      tokenHash: owner.tokenHash,
    });
    expect(dupToken.error?.code).toBe("CONFLICT");
  });

  it("rejects malformed hashes without writing anything", async () => {
    const result = await t.mutation(api.workspaces.create, {
      workspaceHash: "short",
      name: "x",
      device: deviceInfo("d"),
      tokenHash: hex("t"),
    });
    expect(result.error?.code).toBe("INVALID_ARGUMENT");
    const count = await t.run(async (ctx) => (await ctx.db.query("workspaces").collect()).length);
    expect(count).toBe(1);
  });

  it("is rate limited", async () => {
    let limited = false;
    for (let i = 0; i < 15 && !limited; i++) {
      const result = await t.mutation(api.workspaces.create, {
        workspaceHash: hex(`w-${i}`),
        name: "spam",
        device: deviceInfo("d"),
        tokenHash: hex(`t-${i}`),
      });
      limited = result.error?.code === "PAIRING_LOCKED";
    }
    expect(limited).toBe(true);
  });
});

describe("pairing", () => {
  it("submitRequest with no open session answers PAIRING_CLOSED", async () => {
    const result = await t.mutation(api.pairingSessions.submitRequest, {
      codeHash: hex("nothing-open"),
      device: { ...deviceInfo("j") },
    });
    expect(result).toMatchObject({ data: null, error: { code: "PAIRING_CLOSED" } });
  });

  it("locks the session after 5 wrong codes, even for the real code", async () => {
    const opened = await t.mutation(api.pairingSessions.open, {
      ...auth(owner),
      codeHash: hex("real-code"),
    });
    const sessionId = opened.data!.sessionId;
    const submit = (codeHash: string) =>
      t.mutation(api.pairingSessions.submitRequest, {
        codeHash,
        device: { ...deviceInfo("attacker") },
      });

    for (let i = 0; i < 5; i++) {
      const wrong = await submit(hex(`guess-${i}`));
      expect(wrong.error?.code).toBe("PAIRING_CLOSED");
    }
    const status = await t.query(api.pairingSessions.getPending, { ...auth(owner), sessionId });
    expect(status.data?.status).toBe("cancelled");

    const real = await submit(hex("real-code"));
    expect(real).toMatchObject({ data: null, error: { code: "PAIRING_LOCKED" } });
  });

  it("four wrong codes do not lock the session", async () => {
    await t.mutation(api.pairingSessions.open, { ...auth(owner), codeHash: hex("real-code") });
    for (let i = 0; i < 4; i++) {
      await t.mutation(api.pairingSessions.submitRequest, {
        codeHash: hex(`guess-${i}`),
        device: { ...deviceInfo("a") },
      });
    }
    const real = await t.mutation(api.pairingSessions.submitRequest, {
      codeHash: hex("real-code"),
      device: { ...deviceInfo("joiner") },
    });
    expect(real.error).toBeNull();
  });

  it("rejects the right code after the 5-minute TTL as PAIRING_EXPIRED", async () => {
    await t.mutation(api.pairingSessions.open, { ...auth(owner), codeHash: hex("late") });
    await advance(5 * MINUTE + 1000);
    const result = await t.mutation(api.pairingSessions.submitRequest, {
      codeHash: hex("late"),
      device: { ...deviceInfo("slow") },
    });
    expect(result).toMatchObject({ data: null, error: { code: "PAIRING_EXPIRED" } });
  });

  it("treats a session as expired at the TTL even before the sweep ran", async () => {
    const opened = await t.mutation(api.pairingSessions.open, {
      ...auth(owner),
      codeHash: hex("late"),
    });
    // Move the clock without letting scheduled functions run.
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    const result = await t.mutation(api.pairingSessions.submitRequest, {
      codeHash: hex("late"),
      device: { ...deviceInfo("slow") },
    });
    expect(result.error?.code).toBe("PAIRING_EXPIRED");
    const pending = await t.query(api.pairingSessions.getPending, {
      ...auth(owner),
      sessionId: opened.data!.sessionId,
    });
    expect(pending.data?.status).toBe("expired");
  });

  it("the scheduled sweep expires an unused session", async () => {
    const opened = await t.mutation(api.pairingSessions.open, {
      ...auth(owner),
      codeHash: hex("x"),
    });
    await advance(5 * MINUTE);
    const row = await t.run(async (ctx) => {
      const id = ctx.db.normalizeId("pairingSessions", opened.data!.sessionId)!;
      return ctx.db.get(id);
    });
    expect(row?.status).toBe("expired");
  });

  it("a code is single use", async () => {
    const joined = await openAndJoin(t, owner, "once");
    const again = await t.mutation(api.pairingSessions.submitRequest, {
      codeHash: joined.codeHash,
      device: { ...deviceInfo("second") },
    });
    expect(again.error?.code).toBe("PAIRING_CLOSED");
  });

  it("rate limits submitRequest while still counting wrong codes", async () => {
    await t.mutation(api.pairingSessions.open, { ...auth(owner), codeHash: hex("real") });
    let limited = 0;
    for (let i = 0; i < 30; i++) {
      const result = await t.mutation(api.pairingSessions.submitRequest, {
        codeHash: hex(`g-${i}`),
        device: { ...deviceInfo("a") },
      });
      if (result.error?.message.includes("retry in")) limited++;
    }
    expect(limited).toBeGreaterThan(0);
    // The five counted failures locked the session regardless of the limiter.
    const rows = await t.run(async (ctx) => ctx.db.query("pairingSessions").collect());
    expect(rows[0]).toMatchObject({ status: "cancelled", failedAttempts: 5 });
  });

  it.each(["runner", "guest"] as const)("approve by a %s device is UNAUTHORIZED", async (role) => {
    const actor = await pairDevice(role, `actor-${role}`);
    const joined = await openAndJoin(t, owner, "target");
    const result = await t.mutation(api.pairingSessions.approve, {
      ...auth(actor),
      sessionId: joined.sessionId,
      assignedRole: "owner",
      encryptedWorkspaceKey: "sealed",
      issuedTokenHash: hex("evil"),
    });
    expect(result).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });

    const devices = await t.query(api.devices.list, auth(owner));
    expect(devices.data).toHaveLength(2); // owner + the actor only
    const session = await t.query(api.pairingSessions.getPending, {
      ...auth(owner),
      sessionId: joined.sessionId,
    });
    expect(session.data?.status).toBe("pending");
  });

  it("open, cancel and getPending are owner-only", async () => {
    const guest = await pairDevice("guest", "g");
    const open = await t.mutation(api.pairingSessions.open, { ...auth(guest), codeHash: hex("g") });
    expect(open.error?.code).toBe("UNAUTHORIZED");

    const joined = await openAndJoin(t, owner, "t");
    const peek = await t.query(api.pairingSessions.getPending, {
      ...auth(guest),
      sessionId: joined.sessionId,
    });
    expect(peek.error?.code).toBe("UNAUTHORIZED");
    const cancel = await t.mutation(api.pairingSessions.cancel, {
      ...auth(guest),
      sessionId: joined.sessionId,
    });
    expect(cancel.error?.code).toBe("UNAUTHORIZED");
  });

  it("an owner of another workspace cannot touch the session", async () => {
    const other = await createWorkspace(t, "other");
    const joined = await openAndJoin(t, owner, "t");
    const result = await t.mutation(api.pairingSessions.approve, {
      ...auth(other),
      sessionId: joined.sessionId,
      assignedRole: "runner",
      encryptedWorkspaceKey: "sealed",
      issuedTokenHash: hex("x"),
    });
    expect(result.error?.code).toBe("INVALID_ARGUMENT");
  });

  it("tells the joiner who owns the session, taken from the owner's device row", async () => {
    const codeHash = hex("owner-identity");
    await t.mutation(api.pairingSessions.open, { ...auth(owner), codeHash });
    const submitted = await t.mutation(api.pairingSessions.submitRequest, {
      codeHash,
      device: {
        ...deviceInfo("joiner"),
        // Nothing the joiner sends can name the owner; only the stored row does.
        name: "claims-to-be-owner",
      },
    });
    expect(submitted.data?.owner).toEqual({
      deviceId: owner.deviceId,
      name: "owner-box",
      signPublicKey: deviceInfo("x").signPublicKey,
    });
  });

  it("exposes the pending device to the owner only, and approve copies its keys", async () => {
    const joined = await openAndJoin(t, owner, "sas");
    const pending = await t.query(api.pairingSessions.getPending, {
      ...auth(owner),
      sessionId: joined.sessionId,
    });
    expect(pending.data?.pendingDevice).toMatchObject({ name: "joiner-sas" });

    const approved = await approve(t, owner, joined, "guest");
    expect(approved.error).toBeNull();
    const devices = await t.query(api.devices.list, auth(owner));
    const created = devices.data?.find((d) => d.id === approved.data?.deviceId);
    expect(created).toMatchObject({
      role: "guest",
      exchangePublicKey: deviceInfo("x").exchangePublicKey,
      keyVersion: 1,
    });
  });

  it("approve is refused for an expired or already approved session", async () => {
    const joined = await openAndJoin(t, owner, "late");
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    const late = await approve(t, owner, joined);
    expect(late.error?.code).toBe("PAIRING_EXPIRED");

    const second = await openAndJoin(t, owner, "twice");
    expect((await approve(t, owner, second)).error).toBeNull();
    const twice = await approve(t, owner, { ...second, tokenHash: hex("other") });
    expect(twice.error?.code).toBe("PAIRING_CLOSED");
  });

  it("cancel moves a pending session to cancelled and the joiner sees it", async () => {
    const joined = await openAndJoin(t, owner, "c");
    const cancelled = await t.mutation(api.pairingSessions.cancel, {
      ...auth(owner),
      sessionId: joined.sessionId,
    });
    expect(cancelled.error).toBeNull();
    const view = await t.query(api.pairingSessions.getSession, {
      sessionId: joined.sessionId,
      codeHash: joined.codeHash,
    });
    expect(view.data?.status).toBe("cancelled");
  });

  it("opening a new session supersedes the previous live one", async () => {
    const first = await t.mutation(api.pairingSessions.open, {
      ...auth(owner),
      codeHash: hex("1"),
    });
    await t.mutation(api.pairingSessions.open, { ...auth(owner), codeHash: hex("2") });
    const old = await t.query(api.pairingSessions.getPending, {
      ...auth(owner),
      sessionId: first.data!.sessionId,
    });
    expect(old.data?.status).toBe("cancelled");
  });
});

describe("claim and secret retention", () => {
  it("joiner can poll only with the matching code hash", async () => {
    const joined = await openAndJoin(t, owner, "poll");
    const wrong = await t.query(api.pairingSessions.getSession, {
      sessionId: joined.sessionId,
      codeHash: hex("wrong"),
    });
    expect(wrong).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });

    const before = await t.query(api.pairingSessions.getSession, {
      sessionId: joined.sessionId,
      codeHash: joined.codeHash,
    });
    expect(before.data).toEqual({ sessionId: joined.sessionId, status: "pending" });
  });

  it("purges the sealed key exactly 60s after the claim", async () => {
    const joined = await openAndJoin(t, owner, "claim");
    const approved = await approve(t, owner, joined, "runner");
    const poll = () =>
      t.query(api.pairingSessions.getSession, {
        sessionId: joined.sessionId,
        codeHash: joined.codeHash,
      });

    const view = await poll();
    expect(view.data).toMatchObject({
      status: "approved",
      assignedRole: "runner",
      workspaceId: owner.workspaceId,
      deviceId: approved.data?.deviceId,
    });
    expect(view.data?.encryptedWorkspaceKey).toContain("sealed-bytes");

    await advance(20_000);
    const ack = await t.mutation(api.pairingSessions.ackClaim, {
      sessionId: joined.sessionId,
      codeHash: joined.codeHash,
    });
    expect(ack.error).toBeNull();
    // Idempotent: a second ack must not reschedule or fail.
    expect(
      (
        await t.mutation(api.pairingSessions.ackClaim, {
          sessionId: joined.sessionId,
          codeHash: joined.codeHash,
        })
      ).error,
    ).toBeNull();

    // The approval-time safety net fires at +60s from approval, 40s before the claim retention ends.
    await advance(45_000);
    expect((await poll()).data?.encryptedWorkspaceKey).toBeDefined();
    await advance(14_000);
    expect((await poll()).data?.encryptedWorkspaceKey).toBeDefined();
    await advance(1_000);
    const after = await poll();
    expect(after.data?.status).toBe("approved");
    expect(after.data?.encryptedWorkspaceKey).toBeUndefined();

    // The claimed device stays valid.
    const list = await t.query(api.devices.list, { ...auth(owner) });
    expect(list.data?.find((d) => d.id === approved.data?.deviceId)?.revokedAt).toBeUndefined();
    const stored = await t.run(async (ctx) => ctx.db.query("pairingSessions").collect());
    expect(stored[0]?.encryptedWorkspaceKey).toBeUndefined();
    expect(stored[0]?.pendingDevice).toBeUndefined();
  });

  it("an unclaimed approval is purged after 60s and its orphan device revoked", async () => {
    const joined = await openAndJoin(t, owner, "orphan");
    const approved = await approve(t, owner, joined, "runner");
    await advance(59_000);
    const mid = await t.query(api.pairingSessions.getSession, {
      sessionId: joined.sessionId,
      codeHash: joined.codeHash,
    });
    expect(mid.data?.encryptedWorkspaceKey).toBeDefined();

    await advance(1_000);
    const end = await t.query(api.pairingSessions.getSession, {
      sessionId: joined.sessionId,
      codeHash: joined.codeHash,
    });
    expect(end.data).toMatchObject({ status: "expired" });
    expect(end.data?.encryptedWorkspaceKey).toBeUndefined();

    const listed = await t.query(api.devices.list, auth(owner));
    expect(listed.data?.find((d) => d.id === approved.data?.deviceId)?.revokedAt).toBeDefined();
  });

  it("ackClaim is refused for a session that was never approved", async () => {
    const joined = await openAndJoin(t, owner, "early");
    const ack = await t.mutation(api.pairingSessions.ackClaim, {
      sessionId: joined.sessionId,
      codeHash: joined.codeHash,
    });
    expect(ack.error?.code).toBe("PAIRING_CLOSED");
  });
});

describe("key rotation", () => {
  it("lets the owner rotate and each device fetch and acknowledge its sealed key", async () => {
    const runner = await pairDevice("runner", "r");
    const guest = await pairDevice("guest", "g");

    const incomplete = await t.mutation(api.devices.updateKeyVersion, {
      ...auth(owner),
      keyVersion: 2,
      sealedKeys: [{ deviceId: runner.deviceId, encryptedWorkspaceKey: "sealed-r" }],
    });
    expect(incomplete.error?.code).toBe("INVALID_ARGUMENT");
    expect((await t.query(api.workspaces.get, auth(owner))).data?.keyVersion).toBe(1);

    const denied = await t.mutation(api.devices.updateKeyVersion, {
      ...auth(runner),
      keyVersion: 2,
      sealedKeys: [],
    });
    expect(denied.error?.code).toBe("UNAUTHORIZED");

    const rotated = await t.mutation(api.devices.updateKeyVersion, {
      ...auth(owner),
      keyVersion: 2,
      sealedKeys: [
        { deviceId: runner.deviceId, encryptedWorkspaceKey: "sealed-r" },
        { deviceId: guest.deviceId, encryptedWorkspaceKey: "sealed-g" },
      ],
    });
    expect(rotated.data).toEqual({ keyVersion: 2 });
    expect((await t.query(api.workspaces.get, auth(owner))).data?.keyVersion).toBe(2);

    expect((await t.query(api.devices.getMyEncryptedKey, auth(runner))).data).toEqual({
      keyVersion: 2,
      encryptedWorkspaceKey: "sealed-r",
    });
    expect((await t.query(api.devices.getMyEncryptedKey, auth(guest))).data).toEqual({
      keyVersion: 2,
      encryptedWorkspaceKey: "sealed-g",
    });
    expect((await t.query(api.devices.getMyEncryptedKey, auth(owner))).data).toBeNull();

    const ack = await t.mutation(api.devices.updateKeyVersion, { ...auth(runner), keyVersion: 2 });
    expect(ack.data).toEqual({ keyVersion: 2 });
    expect((await t.query(api.devices.getMyEncryptedKey, auth(runner))).data).toBeNull();

    const skip = await t.mutation(api.devices.updateKeyVersion, { ...auth(guest), keyVersion: 5 });
    expect(skip.error?.code).toBe("INVALID_ARGUMENT");
    const downgrade = await t.mutation(api.devices.updateKeyVersion, {
      ...auth(runner),
      keyVersion: 1,
    });
    expect(downgrade.error?.code).toBe("INVALID_ARGUMENT");
  });

  it("a revoked device is excluded from the rotation and cannot fetch a key", async () => {
    const runner = await pairDevice("runner", "r");
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: runner.deviceId });
    const rotated = await t.mutation(api.devices.updateKeyVersion, {
      ...auth(owner),
      keyVersion: 2,
      sealedKeys: [],
    });
    expect(rotated.error).toBeNull();
    const fetched = await t.query(api.devices.getMyEncryptedKey, auth(runner));
    expect(fetched.error?.code).toBe("DEVICE_REVOKED");
  });
});
