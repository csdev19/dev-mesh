// @vitest-environment edge-runtime
import { generateSigningKeypair } from "@dev-mesh/crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { newBackend, type Backend } from "./support/backend";
import {
  buildRun,
  createSigningWorkspace,
  nextIds,
  registerAction,
  triggerArgs,
  type RunBuild,
  type SigningOwner,
} from "./support/actions";
import { auth, pairDevice, type Ctx } from "./support/fixtures";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

let t: Backend;
let owner: SigningOwner;
let runner: Ctx;
let otherRunner: Ctx;
let guest: Ctx;
let action: Awaited<ReturnType<typeof registerAction>>;

beforeEach(async () => {
  vi.useFakeTimers();
  t = newBackend();
  owner = await createSigningWorkspace(t);
  runner = await pairDevice(t, owner, "runner", "r1");
  otherRunner = await pairDevice(t, owner, "runner", "r2");
  guest = await pairDevice(t, owner, "guest", "g");
  action = await registerAction(t, runner);
});

afterEach(() => {
  vi.useRealTimers();
});

async function run(overrides: Partial<RunBuild> = {}) {
  return buildRun({
    owner,
    actionId: action.id,
    actionVersionHash: action.versionHash,
    targetDeviceId: runner.deviceId,
    ...overrides,
  });
}

async function triggerOk(overrides: Partial<RunBuild> = {}) {
  const signed = await run(overrides);
  const result = await t.mutation(api.actionRuns.trigger, triggerArgs(owner, signed));
  if (result.error !== null) throw new Error(result.error.message);
  return { ...result.data, signed };
}

async function triggerErr(overrides: Partial<RunBuild> = {}, who: Pick<Ctx, "tokenHash"> = owner) {
  const signed = await run(overrides);
  const result = await t.mutation(api.actionRuns.trigger, triggerArgs(who, signed));
  return result.error;
}

describe("actionRuns.trigger", () => {
  it("stores the signed run as queued, verbatim", async () => {
    const { signed, ...queued } = await triggerOk();
    expect(queued.status).toBe("queued");
    expect(queued.runId).toBe(signed.runId);

    const rows = (
      await t.query(api.actionRuns.listQueuedForTarget, {
        ...auth(runner),
        targetDeviceId: runner.deviceId,
      })
    ).data;
    expect(rows).toHaveLength(1);
    expect(rows?.[0]).toMatchObject({
      id: queued.id,
      runId: signed.runId,
      actionId: action.id,
      actionVersionHash: action.versionHash,
      targetDeviceId: runner.deviceId,
      issuerDeviceId: owner.deviceId,
      params: { suite: "unit" },
      cwd: "/home/dev/app",
      issuedAt: signed.issuedAt,
      nonce: signed.nonce,
      expiresAt: signed.expiresAt,
      signature: signed.signature,
      status: "queued",
    });
    // Convex holds no plaintext output, only the ciphertext columns once completed.
    expect(rows?.[0]).not.toHaveProperty("outputCiphertext");
  });

  it("refuses guest and runner devices", async () => {
    for (const who of [guest, runner]) {
      expect((await triggerErr({}, who))?.code).toBe("UNAUTHORIZED");
    }
    expect((await t.query(api.actionRuns.listRecent, auth(owner))).data?.runs).toHaveLength(0);
  });

  it("refuses a revoked caller", async () => {
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: runner.deviceId });
    const second = await pairDevice(t, owner, "owner", "o2");
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: second.deviceId });
    expect((await triggerErr({}, second))?.code).toBe("DEVICE_REVOKED");
  });

  it("refuses a revoked, foreign or guest target", async () => {
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: otherRunner.deviceId });
    const revoked = await triggerErr({ targetDeviceId: otherRunner.deviceId });
    expect(revoked?.code).toBe("CONFLICT");

    const foreignOwner = await createSigningWorkspace(t, "b");
    const foreignRunner = await pairDevice(t, foreignOwner, "runner", "fr");
    const foreign = await triggerErr({ targetDeviceId: foreignRunner.deviceId });
    const missing = await triggerErr({ targetDeviceId: "nope" });
    expect(foreign).toEqual(missing);
    expect(foreign?.code).toBe("INVALID_ARGUMENT");

    expect((await triggerErr({ targetDeviceId: guest.deviceId }))?.code).toBe("INVALID_ARGUMENT");
  });

  it("refuses a tampered or wrongly keyed signature", async () => {
    const tampered = await run();
    const swapped = await t.mutation(
      api.actionRuns.trigger,
      triggerArgs(owner, { ...tampered, params: { suite: "e2e" } }),
    );
    expect(swapped.error?.code).toBe("INVALID_SIGNATURE");

    const stranger = await generateSigningKeypair();
    expect((await triggerErr({ signWith: stranger.privateKey }))?.code).toBe("INVALID_SIGNATURE");

    const flipped = await run();
    const bad = flipped.signature.startsWith("A")
      ? `B${flipped.signature.slice(1)}`
      : `A${flipped.signature.slice(1)}`;
    const result = await t.mutation(
      api.actionRuns.trigger,
      triggerArgs(owner, { ...flipped, signature: bad }),
    );
    expect(result.error?.code).toBe("INVALID_SIGNATURE");
    expect((await t.query(api.actionRuns.listRecent, auth(owner))).data?.runs).toHaveLength(0);
  });

  it("refuses a signer that is not the authenticated caller", async () => {
    const second = await createSigningOwnerPair();
    // Owner B authenticates but presents a run issued (and signed) by owner A.
    const signed = await run();
    const result = await t.mutation(api.actionRuns.trigger, triggerArgs(second, signed));
    expect(result.error?.code).toBe("UNAUTHORIZED");
    // Owner B claims to be issuer but A's key signed it.
    const forged = await run({ overrides: { issuerDeviceId: second.deviceId } });
    const forgedResult = await t.mutation(api.actionRuns.trigger, triggerArgs(second, forged));
    expect(forgedResult.error?.code).toBe("INVALID_SIGNATURE");
  });

  it("refuses a run for another workspace id", async () => {
    const foreignOwner = await createSigningWorkspace(t, "b");
    const result = await t.mutation(
      api.actionRuns.trigger,
      triggerArgs(
        foreignOwner,
        await run({ overrides: { workspaceId: foreignOwner.workspaceId } }),
      ),
    );
    expect(result.error?.code).toBe("UNAUTHORIZED");
  });

  it("enforces freshness and the validity window", async () => {
    const now = Date.now();
    const cases: Array<[string, Partial<{ issuedAt: number; expiresAt: number }>]> = [
      ["stale", { issuedAt: now - 61 * SECOND, expiresAt: now + MINUTE }],
      ["future", { issuedAt: now + 61 * SECOND, expiresAt: now + 2 * MINUTE }],
      ["expired", { issuedAt: now - 30 * SECOND, expiresAt: now - 1 }],
      ["too long", { issuedAt: now, expiresAt: now + 5 * MINUTE + 1 }],
      ["inverted", { issuedAt: now, expiresAt: now - 5 }],
    ];
    for (const [name, overrides] of cases) {
      expect((await triggerErr({ overrides }))?.code, name).toBe("INVALID_ARGUMENT");
    }
    // Inside every limit: edges are accepted.
    await triggerOk({ overrides: { issuedAt: now - 59 * SECOND, expiresAt: now + 4 * MINUTE } });
  });

  it("rejects duplicate runIds and nonces", async () => {
    const first = await triggerOk();
    const sameRunId = await triggerErr({ overrides: { runId: first.runId } });
    expect(sameRunId?.code).toBe("CONFLICT");
    const sameNonce = await triggerErr({ overrides: { nonce: first.signed.nonce } });
    expect(sameNonce?.code).toBe("CONFLICT");
    expect((await t.query(api.actionRuns.listRecent, auth(owner))).data?.runs).toHaveLength(1);
  });

  it("refuses malformed ids, nonces and params", async () => {
    expect((await triggerErr({ overrides: { runId: "short" } }))?.code).toBe("INVALID_ARGUMENT");
    expect((await triggerErr({ overrides: { nonce: "short" } }))?.code).toBe("INVALID_ARGUMENT");
    for (const suite of ["; touch /tmp/pwned", "unit extra", "-rf", "../x"]) {
      expect((await triggerErr({ overrides: { params: { suite } } }))?.code, suite).toBe(
        "INVALID_ARGUMENT",
      );
    }
    expect((await triggerErr({ overrides: { params: {} } }))?.code).toBe("INVALID_ARGUMENT");
    expect((await triggerErr({ overrides: { params: { suite: "unit", extra: "x" } } }))?.code).toBe(
      "INVALID_ARGUMENT",
    );
    expect((await triggerErr({ overrides: { cwd: "/etc" } }))?.code).toBe("INVALID_ARGUMENT");
  });

  it("refuses unapproved, outdated, foreign and wrong-target actions", async () => {
    expect((await triggerErr({ actionVersionHash: "0".repeat(64) }))?.code).toBe("CONFLICT");

    await t.mutation(api.actions.setApprovalStatus, {
      ...auth(runner),
      actionId: action.id,
      versionHash: action.versionHash,
      status: "pending_approval",
    });
    expect((await triggerErr())?.code).toBe("CONFLICT");
    await t.mutation(api.actions.setApprovalStatus, {
      ...auth(runner),
      actionId: action.id,
      versionHash: action.versionHash,
      status: "approved",
    });

    expect((await triggerErr({ targetDeviceId: otherRunner.deviceId }))?.code).toBe(
      "INVALID_ARGUMENT",
    );
    const missing = await triggerErr({ actionId: "nope" });
    const foreignOwner = await createSigningWorkspace(t, "b");
    const foreignRunner = await pairDevice(t, foreignOwner, "runner", "fr");
    const foreignAction = await registerAction(t, foreignRunner);
    const foreign = await triggerErr({ actionId: foreignAction.id });
    expect(foreign).toEqual(missing);
    expect(missing?.code).toBe("INVALID_ARGUMENT");
  });

  it("rate limits triggers per device", async () => {
    for (let i = 0; i < 10; i += 1) await triggerOk();
    expect((await triggerErr())?.code).toBe("RATE_LIMITED");
    await vi.advanceTimersByTimeAsync(7 * SECOND);
    await triggerOk({ overrides: { issuedAt: Date.now(), expiresAt: Date.now() + MINUTE } });
  });

  it("rejects an unclaimed run at expiresAt and drops it from the queue", async () => {
    const queued = await triggerOk();
    await vi.advanceTimersByTimeAsync(MINUTE + 5);
    await t.finishInProgressScheduledFunctions();
    const queue = await t.query(api.actionRuns.listQueuedForTarget, {
      ...auth(runner),
      targetDeviceId: runner.deviceId,
    });
    expect(queue.data).toHaveLength(0);
    const recent = await t.query(api.actionRuns.listRecent, auth(owner));
    expect(recent.data?.runs[0]).toMatchObject({
      id: queued.id,
      status: "rejected",
      rejectionReason: "EXPIRED",
    });
    // The sweep never touches a run that was claimed.
    const next = await triggerOk({
      overrides: { issuedAt: Date.now(), expiresAt: Date.now() + MINUTE },
    });
    await t.mutation(api.actionRuns.claim, { ...auth(runner), runId: next.runId });
    await vi.advanceTimersByTimeAsync(MINUTE + 5);
    await t.finishInProgressScheduledFunctions();
    const claimed = await t.query(api.actionRuns.listRecent, { ...auth(owner), status: "running" });
    expect(claimed.data?.runs).toHaveLength(1);
  });

  it("bounds the queue of one target", async () => {
    for (let i = 0; i < 100; i += 1) {
      const { runId, nonce } = nextIds();
      const signed = await run({ overrides: { runId, nonce } });
      await t.run(async (ctx) => {
        await ctx.db.insert("actionRuns", {
          runId,
          workspaceId: owner.workspaceId as Id<"workspaces">,
          actionId: action.id as Id<"actions">,
          actionVersionHash: signed.actionVersionHash,
          targetDeviceId: runner.deviceId as Id<"devices">,
          issuerDeviceId: owner.deviceId as Id<"devices">,
          params: signed.params,
          cwd: signed.cwd,
          issuedAt: signed.issuedAt,
          nonce,
          expiresAt: signed.expiresAt,
          signature: signed.signature,
          status: "queued",
        });
      });
    }
    expect((await triggerErr())?.code).toBe("CONFLICT");
  });
});

describe("actionRuns.claim", () => {
  it("moves queued to running exactly once, for the target only", async () => {
    const queued = await triggerOk();
    for (const who of [owner, otherRunner, guest]) {
      const denied = await t.mutation(api.actionRuns.claim, { ...auth(who), runId: queued.runId });
      expect(denied.error?.code).toBe("UNAUTHORIZED");
    }
    const claimed = await t.mutation(api.actionRuns.claim, {
      ...auth(runner),
      runId: queued.runId,
    });
    expect(claimed.data).toMatchObject({ status: "running", runId: queued.runId });
    expect(Math.abs((claimed.data?.startedAt ?? 0) - Date.now())).toBeLessThan(1000);

    const again = await t.mutation(api.actionRuns.claim, { ...auth(runner), runId: queued.runId });
    expect(again.error?.code).toBe("CONFLICT");
    const queue = await t.query(api.actionRuns.listQueuedForTarget, {
      ...auth(runner),
      targetDeviceId: runner.deviceId,
    });
    expect(queue.data).toHaveLength(0);
  });

  it("answers identically for a missing run and another workspace's run", async () => {
    const queued = await triggerOk();
    const foreignOwner = await createSigningWorkspace(t, "b");
    const foreign = await t.mutation(api.actionRuns.claim, {
      ...auth(foreignOwner),
      runId: queued.runId,
    });
    const missing = await t.mutation(api.actionRuns.claim, {
      ...auth(foreignOwner),
      runId: "missing-run-id-0001",
    });
    expect(foreign.error).toEqual(missing.error);
    expect(foreign.error?.code).toBe("INVALID_ARGUMENT");
  });
});

describe("actionRuns.complete", () => {
  async function claimed() {
    const queued = await triggerOk();
    await t.mutation(api.actionRuns.claim, { ...auth(runner), runId: queued.runId });
    return queued;
  }
  const done = (runId: string, extra: Record<string, unknown> = {}) => ({
    ...auth(runner),
    runId,
    status: "succeeded" as const,
    exitCode: 0,
    finishedAt: Date.now(),
    ...extra,
  });

  it("completes with a bounded ciphertext tail, for the target only", async () => {
    const queued = await claimed();
    for (const who of [owner, otherRunner, guest]) {
      const denied = await t.mutation(api.actionRuns.complete, done(queued.runId, auth(who)));
      expect(denied.error?.code).toBe("UNAUTHORIZED");
    }
    const outputCiphertext = "A".repeat(24_576);
    const result = await t.mutation(
      api.actionRuns.complete,
      done(queued.runId, {
        outputCiphertext,
        outputNonce: "bm9uY2Utbm9uY2U1",
        outputKeyVersion: 1,
      }),
    );
    expect(result.data).toMatchObject({
      status: "succeeded",
      exitCode: 0,
      outputCiphertext,
      outputKeyVersion: 1,
    });
    expect(result.data?.finishedAt).toBeLessThanOrEqual(Date.now());
  });

  it("never hands the output ciphertext to a guest or a foreign runner, through any query", async () => {
    const queued = await claimed();
    const outputCiphertext = "QUJDREVGRw";
    const completed = await t.mutation(
      api.actionRuns.complete,
      done(queued.runId, {
        outputCiphertext,
        outputNonce: "bm9uY2Utbm9uY2U1",
        outputKeyVersion: 1,
      }),
    );
    expect(completed.data?.outputCiphertext).toBe(outputCiphertext);

    const seenBy = async (who: Pick<Ctx, "tokenHash" | "workspaceId">, extra = {}) =>
      (await t.query(api.actionRuns.listRecent, { ...auth(who), ...extra })).data?.runs ?? [];

    // Owners and the run's target read it, on every filter.
    for (const who of [owner, runner]) {
      for (const extra of [
        {},
        { targetDeviceId: runner.deviceId },
        { status: "succeeded" as const },
      ]) {
        const rows = await seenBy(who, extra);
        expect(rows[0]?.outputCiphertext, `${who.tokenHash} ${JSON.stringify(extra)}`).toBe(
          outputCiphertext,
        );
        expect(rows[0]?.outputNonce).toBeDefined();
      }
    }

    // A guest and another runner get the row (it is visible by design) without the output.
    for (const who of [guest, otherRunner]) {
      for (const extra of [
        {},
        { targetDeviceId: runner.deviceId },
        { status: "succeeded" as const },
      ]) {
        const rows = await seenBy(who, extra);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ runId: queued.runId, status: "succeeded", exitCode: 0 });
        expect(rows[0]).not.toHaveProperty("outputCiphertext");
        expect(rows[0]).not.toHaveProperty("outputNonce");
        expect(rows[0]).not.toHaveProperty("outputKeyVersion");
      }
      // The only other run readers refuse them outright.
      const queue = await t.query(api.actionRuns.listQueuedForTarget, {
        ...auth(who),
        targetDeviceId: runner.deviceId,
      });
      expect(queue.error?.code).toBe("UNAUTHORIZED");
      expect(JSON.stringify(queue)).not.toContain(outputCiphertext);
      const claim = await t.mutation(api.actionRuns.claim, { ...auth(who), runId: queued.runId });
      expect(JSON.stringify(claim)).not.toContain(outputCiphertext);
    }
  });

  it("rejects an oversized or malformed output", async () => {
    const queued = await claimed();
    const nonce = { outputNonce: "bm9uY2Utbm9uY2U1", outputKeyVersion: 1 };
    const cases: Record<string, Record<string, unknown>> = {
      "over 24 KB": { outputCiphertext: "A".repeat(24_577), ...nonce },
      "not base64url": { outputCiphertext: "not base64 !!", ...nonce },
      "no nonce": { outputCiphertext: "QUJD" },
      "future key": { outputCiphertext: "QUJD", outputNonce: "bm9uY2U", outputKeyVersion: 2 },
      "zero key": { outputCiphertext: "QUJD", outputNonce: "bm9uY2U", outputKeyVersion: 0 },
      "nonce only": { outputNonce: "bm9uY2U" },
      "reason without rejection": { rejectionReason: "STALE" },
      "fractional exit": { exitCode: 1.5 },
    };
    for (const [name, extra] of Object.entries(cases)) {
      const result = await t.mutation(api.actionRuns.complete, done(queued.runId, extra));
      expect(result.error?.code, name).toBe("INVALID_ARGUMENT");
    }
    // A failed completion changed nothing.
    const row = (await t.query(api.actionRuns.listRecent, auth(owner))).data?.runs[0];
    expect(row?.status).toBe("running");
    expect(row).not.toHaveProperty("outputCiphertext");
  });

  it("only ever moves forward: queued, running, one final status", async () => {
    const queued = await triggerOk();
    const early = await t.mutation(api.actionRuns.complete, done(queued.runId));
    expect(early.error?.code).toBe("CONFLICT");

    await t.mutation(api.actionRuns.claim, { ...auth(runner), runId: queued.runId });
    const finals = ["succeeded", "failed", "timed_out"] as const;
    expect(
      (
        await t.mutation(
          api.actionRuns.complete,
          done(queued.runId, { status: finals[1], exitCode: 2 }),
        )
      ).data?.status,
    ).toBe("failed");
    for (const status of [...finals, "rejected" as const]) {
      const again = await t.mutation(
        api.actionRuns.complete,
        done(queued.runId, {
          status,
          rejectionReason: status === "rejected" ? "STALE" : undefined,
        }),
      );
      expect(again.error?.code, status).toBe("CONFLICT");
    }
    const reclaim = await t.mutation(api.actionRuns.claim, {
      ...auth(runner),
      runId: queued.runId,
    });
    expect(reclaim.error?.code).toBe("CONFLICT");
  });

  it("lets the runner reject straight from queued, with a valid reason", async () => {
    const queued = await triggerOk();
    const noReason = await t.mutation(
      api.actionRuns.complete,
      done(queued.runId, { status: "rejected" }),
    );
    expect(noReason.error?.code).toBe("INVALID_ARGUMENT");
    const bogus = await t.mutation(
      api.actionRuns.complete,
      done(queued.runId, { status: "rejected", rejectionReason: "BECAUSE" }),
    );
    expect(bogus.error?.code).toBe("INVALID_ARGUMENT");
    const rejected = await t.mutation(
      api.actionRuns.complete,
      done(queued.runId, {
        status: "rejected",
        exitCode: undefined,
        rejectionReason: "BAD_SIGNATURE",
      }),
    );
    expect(rejected.data).toMatchObject({ status: "rejected", rejectionReason: "BAD_SIGNATURE" });
  });

  it("rejects an implausible finishedAt", async () => {
    const queued = await claimed();
    const future = await t.mutation(
      api.actionRuns.complete,
      done(queued.runId, { finishedAt: Date.now() + 2 * MINUTE }),
    );
    expect(future.error?.code).toBe("INVALID_ARGUMENT");
  });
});

describe("actionRuns queries", () => {
  it("listQueuedForTarget is for the target device alone and lists only queued runs, oldest first", async () => {
    const first = await triggerOk();
    const second = await triggerOk();
    const third = await triggerOk();
    await t.mutation(api.actionRuns.claim, { ...auth(runner), runId: second.runId });

    const queue = await t.query(api.actionRuns.listQueuedForTarget, {
      ...auth(runner),
      targetDeviceId: runner.deviceId,
    });
    expect(queue.data?.map((r) => r.runId)).toEqual([first.runId, third.runId]);

    for (const who of [owner, otherRunner, guest]) {
      const denied = await t.query(api.actionRuns.listQueuedForTarget, {
        ...auth(who),
        targetDeviceId: runner.deviceId,
      });
      expect(denied.error?.code).toBe("UNAUTHORIZED");
    }
    const other = await t.query(api.actionRuns.listQueuedForTarget, {
      ...auth(otherRunner),
      targetDeviceId: otherRunner.deviceId,
    });
    expect(other.data).toEqual([]);
  });

  async function seedRuns(
    count: number,
    target: Ctx = runner,
    status: "queued" | "succeeded" = "succeeded",
  ) {
    await t.run(async (ctx) => {
      for (let i = 0; i < count; i += 1) {
        const { runId, nonce } = nextIds();
        await ctx.db.insert("actionRuns", {
          runId,
          workspaceId: owner.workspaceId as Id<"workspaces">,
          actionId: action.id as Id<"actions">,
          actionVersionHash: action.versionHash,
          targetDeviceId: target.deviceId as Id<"devices">,
          issuerDeviceId: owner.deviceId as Id<"devices">,
          params: { suite: "unit" },
          cwd: "/home/dev/app",
          issuedAt: Date.now() + i,
          nonce,
          expiresAt: Date.now() + MINUTE,
          signature: "c2ln",
          status,
        });
      }
    });
  }

  it("listRecent pages newest first and caps a page at 50", async () => {
    await seedRuns(55);
    const big = await t.query(api.actionRuns.listRecent, { ...auth(guest), limit: 500 });
    expect(big.data?.runs).toHaveLength(50);
    expect(big.data?.nextCursor).toEqual(expect.any(String));
    const issued = big.data?.runs.map((r) => r.issuedAt) ?? [];
    expect([...issued].sort((a, b) => b - a)).toEqual(issued);

    const rest = await t.query(api.actionRuns.listRecent, {
      ...auth(guest),
      limit: 50,
      cursor: big.data?.nextCursor ?? "",
    });
    expect(rest.data?.runs).toHaveLength(5);
    expect(rest.data?.nextCursor).toBeUndefined();

    const defaults = await t.query(api.actionRuns.listRecent, auth(owner));
    expect(defaults.data?.runs).toHaveLength(20);
  });

  it("filters by target and status and validates its arguments", async () => {
    await seedRuns(3, runner);
    await seedRuns(2, otherRunner, "queued");
    const mine = await t.query(api.actionRuns.listRecent, {
      ...auth(owner),
      targetDeviceId: runner.deviceId,
    });
    expect(mine.data?.runs).toHaveLength(3);
    const queued = await t.query(api.actionRuns.listRecent, { ...auth(owner), status: "queued" });
    expect(queued.data?.runs).toHaveLength(2);
    const both = await t.query(api.actionRuns.listRecent, {
      ...auth(owner),
      targetDeviceId: otherRunner.deviceId,
      status: "succeeded",
    });
    expect(both.data?.runs).toHaveLength(0);

    for (const bad of [{ limit: 0 }, { limit: 1.5 }, { cursor: "garbage" }]) {
      const result = await t.query(api.actionRuns.listRecent, { ...auth(owner), ...bad });
      expect(result.error?.code, JSON.stringify(bad)).toBe("INVALID_ARGUMENT");
    }
  });

  it("never leaks another workspace's runs and treats a foreign target like a missing one", async () => {
    await seedRuns(2);
    const foreignOwner = await createSigningWorkspace(t, "b");
    const foreignRunner = await pairDevice(t, foreignOwner, "runner", "fr");
    expect((await t.query(api.actionRuns.listRecent, auth(foreignOwner))).data?.runs).toEqual([]);
    const foreign = await t.query(api.actionRuns.listRecent, {
      ...auth(foreignOwner),
      targetDeviceId: runner.deviceId,
    });
    const missing = await t.query(api.actionRuns.listRecent, {
      ...auth(foreignOwner),
      targetDeviceId: "nope",
    });
    expect(foreign.error).toEqual(missing.error);
    expect(foreign.error?.code).toBe("INVALID_ARGUMENT");
    const denied = await t.query(api.actionRuns.listQueuedForTarget, {
      ...auth(foreignRunner),
      targetDeviceId: runner.deviceId,
    });
    expect(denied.error?.code).toBe("UNAUTHORIZED");
  });

  it("is unavailable to a revoked device", async () => {
    await t.mutation(api.devices.revoke, { ...auth(owner), deviceId: guest.deviceId });
    expect((await t.query(api.actionRuns.listRecent, auth(guest))).error?.code).toBe(
      "DEVICE_REVOKED",
    );
  });
});

describe("expireIfQueued", () => {
  it("is a no-op for a run that is claimed or not yet due", async () => {
    const queued = await triggerOk();
    const row = (await t.query(api.actionRuns.listRecent, auth(owner))).data?.runs[0];
    await t.mutation(internal.actionRuns.expireIfQueued, { runId: row?.id as Id<"actionRuns"> });
    expect((await t.query(api.actionRuns.listRecent, auth(owner))).data?.runs[0]?.status).toBe(
      "queued",
    );
    await t.mutation(api.actionRuns.claim, { ...auth(runner), runId: queued.runId });
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    await t.mutation(internal.actionRuns.expireIfQueued, { runId: row?.id as Id<"actionRuns"> });
    expect((await t.query(api.actionRuns.listRecent, auth(owner))).data?.runs[0]?.status).toBe(
      "running",
    );
  });
});

/** A second paired owner with its own real signing key. */
async function createSigningOwnerPair(): Promise<SigningOwner> {
  const keys = await generateSigningKeypair();
  const joined = await t.mutation(api.pairingSessions.open, {
    workspaceId: owner.workspaceId,
    tokenHash: owner.tokenHash,
    codeHash: "b".repeat(64),
  });
  if (joined.error !== null) throw new Error(joined.error.message);
  await t.mutation(api.pairingSessions.submitRequest, {
    codeHash: "b".repeat(64),
    device: {
      name: "owner-two",
      platform: "linux",
      capabilities: [],
      signPublicKey: keys.publicKey,
      exchangePublicKey: "ZXhjaGFuZ2Uta2V5",
    },
  });
  const tokenHash = "c".repeat(64);
  const approved = await t.mutation(api.pairingSessions.approve, {
    workspaceId: owner.workspaceId,
    tokenHash: owner.tokenHash,
    sessionId: joined.data.sessionId,
    assignedRole: "owner",
    encryptedWorkspaceKey: JSON.stringify({ version: 1, ciphertext: "sealed-bytes" }),
    issuedTokenHash: tokenHash,
  });
  if (approved.error !== null) throw new Error(approved.error.message);
  await t.mutation(api.pairingSessions.ackClaim, {
    sessionId: joined.data.sessionId,
    codeHash: "b".repeat(64),
  });
  return { workspaceId: owner.workspaceId, tokenHash, deviceId: approved.data.deviceId, keys };
}
