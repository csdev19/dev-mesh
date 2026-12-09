// @vitest-environment edge-runtime
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { newBackend, type Backend } from "./support/backend";
import {
  createSigningWorkspace,
  hashOf,
  registerAction,
  testDefinition,
  type SigningOwner,
} from "./support/actions";
import { auth, createWorkspace, hex, pairDevice, type Ctx } from "./support/fixtures";

let t: Backend;
let owner: SigningOwner;
let runner: Ctx;
let otherRunner: Ctx;
let guest: Ctx;

beforeEach(async () => {
  vi.useFakeTimers();
  t = newBackend();
  owner = await createSigningWorkspace(t);
  runner = await pairDevice(t, owner, "runner", "r1");
  otherRunner = await pairDevice(t, owner, "runner", "r2");
  guest = await pairDevice(t, owner, "guest", "g");
});

afterEach(() => {
  vi.useRealTimers();
});

async function propose(
  who: Ctx,
  target: Ctx,
  overrides: Parameters<typeof testDefinition>[0] = {},
  extra: Record<string, unknown> = {},
) {
  const definition = testDefinition(overrides);
  return t.mutation(api.actions.proposeRemoteEdit, {
    ...auth(who),
    targetDeviceId: target.deviceId,
    definition,
    versionHash: await hashOf(definition),
    proposedAt: Date.now(),
    ...extra,
  });
}

describe("actions.upsertFromHost", () => {
  it("registers an approved action on the calling device and is idempotent per slug", async () => {
    const first = await registerAction(t, runner);
    expect(first.targetDeviceId).toBe(runner.deviceId);
    expect(first.approvalStatus).toBe("approved");
    expect(first.proposedByDeviceId).toBe(runner.deviceId);
    expect(first.versionHash).toBe(await hashOf(testDefinition()));

    const second = await registerAction(t, runner, { label: "Renamed" });
    expect(second.id).toBe(first.id);
    expect(second.label).toBe("Renamed");
    expect((await t.query(api.actions.list, auth(owner))).data).toHaveLength(1);
  });

  it("lets an owner device host actions on itself", async () => {
    const row = await registerAction(t, owner);
    expect(row.targetDeviceId).toBe(owner.deviceId);
  });

  it("refuses a guest", async () => {
    const definition = testDefinition();
    const result = await t.mutation(api.actions.upsertFromHost, {
      ...auth(guest),
      definition,
      versionHash: await hashOf(definition),
    });
    expect(result.error?.code).toBe("UNAUTHORIZED");
  });

  it("has no way to name another device as the target", async () => {
    const definition = testDefinition();
    await expect(
      t.mutation(api.actions.upsertFromHost, {
        ...auth(runner),
        definition,
        versionHash: await hashOf(definition),
        targetDeviceId: otherRunner.deviceId,
      } as never),
    ).rejects.toThrow();
    expect((await t.query(api.actions.list, auth(owner))).data).toHaveLength(0);
  });

  it("stores only a versionHash equal to the recomputed one", async () => {
    const result = await t.mutation(api.actions.upsertFromHost, {
      ...auth(runner),
      definition: testDefinition(),
      versionHash: hex("not-the-hash"),
    });
    expect(result.error?.code).toBe("INVALID_ARGUMENT");
    expect((await t.query(api.actions.list, auth(owner))).data).toHaveLength(0);
  });

  it("refuses unsafe definitions", async () => {
    for (const overrides of [
      { executable: "sh -c" },
      { argsTemplate: ["{{undeclared}}"] },
      { cwd: "relative/dir" },
    ]) {
      const definition = testDefinition(overrides);
      const result = await t.mutation(api.actions.upsertFromHost, {
        ...auth(runner),
        definition,
        versionHash: await hashOf(definition),
      });
      expect(result.error?.code, JSON.stringify(overrides)).toBe("INVALID_ARGUMENT");
    }
  });

  it("returns a pending row to approved when the host registers its local definition", async () => {
    const row = await registerAction(t, runner);
    await propose(owner, runner, { executable: "node" }, { actionId: row.id });
    const again = await registerAction(t, runner);
    expect(again.approvalStatus).toBe("approved");
    expect(again.executable).toBe("bun");
    expect(again.proposerSignature).toBeUndefined();
  });

  it("rejects a revoked device", async () => {
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: runner.deviceId });
    const definition = testDefinition();
    const result = await t.mutation(api.actions.upsertFromHost, {
      ...auth(runner),
      definition,
      versionHash: await hashOf(definition),
    });
    expect(result.error?.code).toBe("DEVICE_REVOKED");
  });
});

describe("actions.proposeRemoteEdit", () => {
  it("makes a brand-new remote action pending_approval", async () => {
    const result = await propose(owner, runner, {}, { proposerSignature: "c2ln" });
    expect(result.error).toBeNull();
    expect(result.data?.approvalStatus).toBe("pending_approval");
    expect(result.data?.targetDeviceId).toBe(runner.deviceId);
    expect(result.data?.proposedByDeviceId).toBe(owner.deviceId);
    expect(result.data?.proposerSignature).toBe("c2ln");
  });

  it("refuses runner and guest proposers", async () => {
    for (const who of [otherRunner, guest]) {
      const result = await propose(who, runner);
      expect(result.error?.code).toBe("UNAUTHORIZED");
    }
    expect((await t.query(api.actions.list, auth(owner))).data).toHaveLength(0);
  });

  it("marks a change to a hashed field pending, but keeps approved for preset and label edits", async () => {
    const row = await registerAction(t, runner);
    vi.setSystemTime(Date.now() + 1_000);
    const presetOnly = await propose(
      owner,
      runner,
      { label: "Suite runner", presets: [{ name: "unit", params: { suite: "unit" } }] },
      { actionId: row.id },
    );
    expect(presetOnly.data?.approvalStatus).toBe("approved");
    expect(presetOnly.data?.presets).toHaveLength(1);
    expect(presetOnly.data?.versionHash).toBe(row.versionHash);

    vi.setSystemTime(Date.now() + 1_000);
    for (const overrides of [
      { executable: "node" },
      { argsTemplate: ["test", "--bail", "{{suite}}"] },
      { cwd: "/home/dev/other" },
      { timeoutMs: 90_000 },
    ]) {
      await registerAction(t, runner);
      vi.setSystemTime(Date.now() + 1_000);
      const edited = await propose(owner, runner, overrides, { actionId: row.id });
      expect(edited.data?.approvalStatus, JSON.stringify(overrides)).toBe("pending_approval");
      expect(edited.data?.versionHash).not.toBe(row.versionHash);
    }
  });

  it("refuses to propose for the caller's own device, a revoked target or a guest target", async () => {
    expect((await propose(owner, owner)).error?.code).toBe("INVALID_ARGUMENT");
    expect((await propose(owner, guest)).error?.code).toBe("INVALID_ARGUMENT");
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: runner.deviceId });
    expect((await propose(owner, runner)).error?.code).toBe("CONFLICT");
  });

  it("requires the recomputed hash, a fresh proposedAt and a unique slug", async () => {
    const definition = testDefinition();
    const wrongHash = await t.mutation(api.actions.proposeRemoteEdit, {
      ...auth(owner),
      targetDeviceId: runner.deviceId,
      definition,
      versionHash: hex("forged"),
      proposedAt: Date.now(),
    });
    expect(wrongHash.error?.code).toBe("INVALID_ARGUMENT");

    const stale = await propose(owner, runner, {}, { proposedAt: Date.now() - 61_000 });
    expect(stale.error?.code).toBe("INVALID_ARGUMENT");

    const first = await propose(owner, runner);
    expect(first.error).toBeNull();
    vi.setSystemTime(Date.now() + 1_000);
    const dup = await propose(owner, runner);
    expect(dup.error?.code).toBe("CONFLICT");
  });

  it("rejects a replayed older proposal and a slug change", async () => {
    const row = await registerAction(t, runner);
    const at = Date.now() + 1_000;
    vi.setSystemTime(at);
    expect(
      (await propose(owner, runner, { timeoutMs: 70_000 }, { actionId: row.id, proposedAt: at }))
        .error,
    ).toBeNull();
    const replay = await propose(
      owner,
      runner,
      { timeoutMs: 50_000 },
      { actionId: row.id, proposedAt: at - 500 },
    );
    expect(replay.error?.code).toBe("CONFLICT");
    const renamed = await propose(
      owner,
      runner,
      { slug: "other" },
      { actionId: row.id, proposedAt: at + 1 },
    );
    expect(renamed.error?.code).toBe("INVALID_ARGUMENT");
  });

  it("answers identically for a missing, foreign and wrong-target action id", async () => {
    const row = await registerAction(t, runner);
    const foreignOwner = await createSigningWorkspace(t, "b");
    const foreignRunner = await pairDevice(t, foreignOwner, "runner", "fr");
    const foreign = await propose(foreignOwner, foreignRunner, {}, { actionId: row.id });
    const missing = await propose(
      owner,
      runner,
      {},
      { actionId: "kd7missing0000000000000000000000" },
    );
    const wrongTarget = await propose(owner, otherRunner, {}, { actionId: row.id });
    expect(foreign.error).toEqual(missing.error);
    expect(wrongTarget.error).toEqual(missing.error);
    expect(missing.error?.code).toBe("INVALID_ARGUMENT");
  });

  it("refuses a target of another workspace exactly like a missing one", async () => {
    const foreignOwner = await createSigningWorkspace(t, "b");
    const foreignRunner = await pairDevice(t, foreignOwner, "runner", "fr");
    const foreign = await propose(owner, foreignRunner);
    const missing = await t.mutation(api.actions.proposeRemoteEdit, {
      ...auth(owner),
      targetDeviceId: "nope",
      definition: testDefinition(),
      versionHash: await hashOf(testDefinition()),
      proposedAt: Date.now(),
    });
    expect(foreign.error).toEqual(missing.error);
    expect(foreign.error?.code).toBe("INVALID_ARGUMENT");
  });
});

describe("actions.setApprovalStatus", () => {
  async function pending() {
    const row = await propose(owner, runner);
    if (row.error !== null) throw new Error(row.error.message);
    return row.data;
  }

  it("lets only the action's target device decide", async () => {
    const row = await pending();
    const approved = await t.mutation(api.actions.setApprovalStatus, {
      ...auth(runner),
      actionId: row.id,
      versionHash: row.versionHash,
      status: "approved",
    });
    expect(approved.data?.approvalStatus).toBe("approved");

    const rejected = await t.mutation(api.actions.setApprovalStatus, {
      ...auth(runner),
      actionId: row.id,
      versionHash: row.versionHash,
      status: "rejected",
    });
    expect(rejected.data?.approvalStatus).toBe("rejected");
  });

  it("refuses every other device: the proposing owner, another runner, a guest", async () => {
    const row = await pending();
    for (const who of [owner, otherRunner, guest]) {
      const result = await t.mutation(api.actions.setApprovalStatus, {
        ...auth(who),
        actionId: row.id,
        versionHash: row.versionHash,
        status: "approved",
      });
      expect(result.error?.code).toBe("UNAUTHORIZED");
    }
    const listed = await t.query(api.actions.list, auth(owner));
    expect(listed.data?.[0]?.approvalStatus).toBe("pending_approval");
  });

  it("refuses an owner on another host approving its own proposed edit", async () => {
    const ownerHost = await pairDevice(t, owner, "owner", "o2");
    const row = await propose(ownerHost, runner);
    expect(row.error).toBeNull();
    const result = await t.mutation(api.actions.setApprovalStatus, {
      ...auth(ownerHost),
      actionId: row.data?.id ?? "",
      versionHash: row.data?.versionHash ?? "",
      status: "approved",
    });
    expect(result.error?.code).toBe("UNAUTHORIZED");
  });

  it("fails when the definition changed after the host reviewed it", async () => {
    const row = await pending();
    const result = await t.mutation(api.actions.setApprovalStatus, {
      ...auth(runner),
      actionId: row.id,
      versionHash: hex("older-review"),
      status: "approved",
    });
    expect(result.error?.code).toBe("CONFLICT");
  });

  it("answers identically for a missing id and another workspace's id", async () => {
    const row = await pending();
    const foreignOwner = await createSigningWorkspace(t, "b");
    const foreign = await t.mutation(api.actions.setApprovalStatus, {
      ...auth(foreignOwner),
      actionId: row.id,
      versionHash: row.versionHash,
      status: "approved",
    });
    const missing = await t.mutation(api.actions.setApprovalStatus, {
      ...auth(foreignOwner),
      actionId: "nope",
      versionHash: row.versionHash,
      status: "approved",
    });
    expect(foreign.error).toEqual(missing.error);
    expect(foreign.error?.code).toBe("INVALID_ARGUMENT");
  });
});

describe("actions.list and actions.remove", () => {
  it("lets any non-revoked device read the catalog, optionally per target", async () => {
    await registerAction(t, runner);
    await registerAction(t, otherRunner, { slug: "lint", label: "Lint" });
    for (const who of [owner, runner, guest]) {
      expect((await t.query(api.actions.list, auth(who))).data).toHaveLength(2);
    }
    const mine = await t.query(api.actions.list, {
      ...auth(guest),
      targetDeviceId: otherRunner.deviceId,
    });
    expect(mine.data?.map((a) => a.slug)).toEqual(["lint"]);

    const foreign = await createWorkspace(t, "z");
    const noRead = await t.query(api.actions.list, {
      ...auth(foreign),
      targetDeviceId: runner.deviceId,
    });
    expect(noRead.error?.code).toBe("INVALID_ARGUMENT");
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: guest.deviceId });
    expect((await t.query(api.actions.list, auth(guest))).error?.code).toBe("DEVICE_REVOKED");
  });

  it("removes for an owner or the target device only", async () => {
    const row = await registerAction(t, runner);
    for (const who of [otherRunner, guest]) {
      const denied = await t.mutation(api.actions.remove, { ...auth(who), actionId: row.id });
      expect(denied.error?.code).toBe("UNAUTHORIZED");
    }
    expect(
      (await t.mutation(api.actions.remove, { ...auth(runner), actionId: row.id })).error,
    ).toBeNull();

    const second = await registerAction(t, runner);
    expect(
      (await t.mutation(api.actions.remove, { ...auth(owner), actionId: second.id })).error,
    ).toBeNull();
    expect((await t.query(api.actions.list, auth(owner))).data).toHaveLength(0);
  });

  it("does not let another workspace remove or learn about an action", async () => {
    const row = await registerAction(t, runner);
    const foreignOwner = await createSigningWorkspace(t, "b");
    const foreign = await t.mutation(api.actions.remove, {
      ...auth(foreignOwner),
      actionId: row.id,
    });
    const missing = await t.mutation(api.actions.remove, {
      ...auth(foreignOwner),
      actionId: "nope",
    });
    expect(foreign.error).toEqual(missing.error);
    expect((await t.query(api.actions.list, auth(owner))).data).toHaveLength(1);
  });
});
