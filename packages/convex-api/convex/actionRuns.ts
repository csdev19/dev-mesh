import { resolveActionArgv, verifyActionRunSignature } from "@dev-mesh/application";
import { normalizeAbsolutePath, type ActionSpec } from "@dev-mesh/domain/schemas";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type QueryCtx } from "./_generated/server";
import {
  canTransition,
  MAX_QUEUED_RUNS_LISTED,
  MAX_QUEUED_RUNS_PER_TARGET,
  parseRunRequest,
  requireRunWindow,
  resolveRunPageSize,
  validateCompletion,
} from "./lib/actionRules";
import { requireDevice } from "./lib/auth";
import { attempt, MeshFailure, resultOf } from "./lib/errors";
import { rateLimiter } from "./lib/rateLimits";
import { canReadRunOutput, publicActionRunValidator, toPublicActionRun } from "./lib/views";
import { actionRunFinalStatusValidator, actionRunStatusValidator } from "./schema";

/**
 * Signed remote action runs (ADR 0009). The control plane is a relay with
 * defence in depth, not an authority:
 *
 * - `trigger` is owner-only, verifies the Ed25519 signature against the
 *   issuer's registered `signPublicKey`, and refuses stale, expired, replayed,
 *   mismatched or over-long runs and unapproved or outdated actions. The
 *   RUNNER re-verifies everything against its own pinned owner keys and its
 *   locally approved definition before it spawns anything.
 * - `claim` / `complete` and the queue subscription belong to the run's
 *   `targetDeviceId` alone.
 * - `params` are plaintext metadata by design (they are part of the signed
 *   payload and the runner needs them verbatim); only the output tail is
 *   end-to-end encrypted ciphertext, capped at 24 KB of base64.
 *
 * A missing run and a run of another workspace answer identically.
 */

const unknownRun = "Unknown run.";

async function loadOwnRun(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
  runId: string,
): Promise<Doc<"actionRuns">> {
  const run = await ctx.db
    .query("actionRuns")
    .withIndex("by_workspace_runId", (q) => q.eq("workspaceId", workspaceId).eq("runId", runId))
    .first();
  if (run === null) throw new MeshFailure("INVALID_ARGUMENT", unknownRun);
  return run;
}

function specOf(action: Doc<"actions">): ActionSpec {
  return {
    executable: action.executable,
    argsTemplate: action.argsTemplate,
    paramsSchema: action.paramsSchema,
    cwd: action.cwd,
    timeoutMs: action.timeoutMs,
  };
}

/**
 * Stores one signed run as `queued`. The run is the domain `ActionRunRequest`
 * verbatim (`workspaceId` doubles as the auth workspace). Owner-only: `guest`
 * and `runner` devices get `UNAUTHORIZED`. A duplicate `runId` or `nonce` in the
 * workspace is a `CONFLICT`.
 */
export const trigger = mutation({
  args: {
    tokenHash: v.string(),
    runId: v.string(),
    workspaceId: v.string(),
    actionId: v.string(),
    actionVersionHash: v.string(),
    targetDeviceId: v.string(),
    issuerDeviceId: v.string(),
    params: v.record(v.string(), v.string()),
    cwd: v.string(),
    issuedAt: v.number(),
    nonce: v.string(),
    expiresAt: v.number(),
    signature: v.string(),
  },
  returns: resultOf(v.object({ id: v.string(), runId: v.string(), status: v.literal("queued") })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { tokenHash, ...request } = args;
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, tokenHash);
      if (device.role !== "owner") throw new MeshFailure("UNAUTHORIZED");

      // `throws: false` semantics via MeshFailure: the handler returns normally,
      // so the consumption commits.
      const limit = await rateLimiter.limit(ctx, "actionTrigger", {
        key: device._id,
        throws: false,
      });
      if (!limit.ok) {
        throw new MeshFailure(
          "RATE_LIMITED",
          `Too many runs; retry in ${Math.ceil(limit.retryAfter / 1000)}s.`,
        );
      }

      const run = parseRunRequest(request);
      if (run.workspaceId !== (workspace._id as string)) throw new MeshFailure("UNAUTHORIZED");
      // The issuer must be the authenticated caller: no signing on behalf of
      // another owner, and a replayed run signed by someone else is refused.
      if (run.issuerDeviceId !== (device._id as string)) throw new MeshFailure("UNAUTHORIZED");
      const now = Date.now();
      requireRunWindow(run, now);
      if (!(await verifyActionRunSignature(run, device.signPublicKey))) {
        throw new MeshFailure("INVALID_SIGNATURE", "The run signature is invalid.");
      }

      const targetId = ctx.db.normalizeId("devices", run.targetDeviceId);
      const target = targetId === null ? null : await ctx.db.get(targetId);
      if (target === null || target.workspaceId !== workspace._id) {
        throw new MeshFailure("INVALID_ARGUMENT", "Unknown device.");
      }
      if (target.revokedAt !== undefined) {
        throw new MeshFailure("CONFLICT", "The target device is revoked.");
      }
      if (target.role === "guest") {
        throw new MeshFailure("INVALID_ARGUMENT", "A guest device cannot run actions.");
      }

      const actionId = ctx.db.normalizeId("actions", run.actionId);
      const action = actionId === null ? null : await ctx.db.get(actionId);
      if (action === null || action.workspaceId !== workspace._id) {
        throw new MeshFailure("INVALID_ARGUMENT", "Unknown action.");
      }
      if (action.targetDeviceId !== target._id) {
        throw new MeshFailure("INVALID_ARGUMENT", "Unknown action.");
      }
      if (action.approvalStatus !== "approved") {
        throw new MeshFailure("CONFLICT", "The action is not approved on its host.");
      }
      if (action.versionHash !== run.actionVersionHash) {
        throw new MeshFailure("CONFLICT", "The action changed; refresh and retry.");
      }
      // Same rules the runner applies, against the catalog copy.
      const resolved = resolveActionArgv(specOf(action), run.params);
      if (resolved.error) throw new MeshFailure("INVALID_ARGUMENT", resolved.error.message);
      if (normalizeAbsolutePath(run.cwd) !== resolved.data.cwd) {
        throw new MeshFailure("INVALID_ARGUMENT", "cwd does not match the action.");
      }

      const sameRunId = await ctx.db
        .query("actionRuns")
        .withIndex("by_workspace_runId", (q) =>
          q.eq("workspaceId", workspace._id).eq("runId", run.runId),
        )
        .first();
      if (sameRunId !== null) throw new MeshFailure("CONFLICT", "This runId was already used.");
      const sameNonce = await ctx.db
        .query("actionRuns")
        .withIndex("by_workspace_nonce", (q) =>
          q.eq("workspaceId", workspace._id).eq("nonce", run.nonce),
        )
        .first();
      if (sameNonce !== null) throw new MeshFailure("CONFLICT", "This nonce was already used.");

      const queued = await ctx.db
        .query("actionRuns")
        .withIndex("by_target_status", (q) =>
          q.eq("targetDeviceId", target._id).eq("status", "queued"),
        )
        .take(MAX_QUEUED_RUNS_PER_TARGET);
      if (queued.length >= MAX_QUEUED_RUNS_PER_TARGET) {
        throw new MeshFailure("CONFLICT", "The target has too many queued runs.");
      }

      const id = await ctx.db.insert("actionRuns", {
        runId: run.runId,
        workspaceId: workspace._id,
        actionId: action._id,
        actionVersionHash: run.actionVersionHash,
        targetDeviceId: target._id,
        issuerDeviceId: device._id,
        params: run.params,
        cwd: run.cwd,
        issuedAt: run.issuedAt,
        nonce: run.nonce,
        expiresAt: run.expiresAt,
        signature: run.signature,
        status: "queued",
      });
      // A run nobody claims must not sit in the queue forever.
      await ctx.scheduler.runAt(run.expiresAt, internal.actionRuns.expireIfQueued, { runId: id });
      return { id: id as string, runId: run.runId, status: "queued" as const };
    }),
});

/** Scheduled at `expiresAt`: rejects a run the target never claimed. No-op otherwise. */
export const expireIfQueued = internalMutation({
  args: { runId: v.id("actionRuns") },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (run === null || run.status !== "queued" || run.expiresAt > Date.now()) return;
    await ctx.db.patch(runId, {
      status: "rejected",
      rejectionReason: "EXPIRED",
      finishedAt: Date.now(),
    });
  },
});

/** Only the run's `targetDeviceId`. Moves `queued` to `running` exactly once. */
export const claim = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), runId: v.string() },
  returns: resultOf(publicActionRunValidator),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const run = await loadOwnRun(ctx, workspace._id, args.runId);
      if (run.targetDeviceId !== device._id) throw new MeshFailure("UNAUTHORIZED");
      if (!canTransition(run.status, "running")) {
        throw new MeshFailure("CONFLICT", "The run is no longer queued.");
      }
      await ctx.db.patch(run._id, { status: "running", startedAt: Date.now() });
      return toPublicActionRun((await ctx.db.get(run._id)) as Doc<"actionRuns">, true);
    }),
});

/**
 * Only the run's `targetDeviceId`. Final statuses: `succeeded`, `failed`,
 * `timed_out`, `rejected` (needs a `rejectionReason`; allowed straight from
 * `queued` because the runner may refuse before it claims). The output is
 * ciphertext only, at most 24576 base64 characters, and is sent whole with
 * its nonce and key version.
 */
export const complete = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    status: actionRunFinalStatusValidator,
    exitCode: v.optional(v.number()),
    rejectionReason: v.optional(v.string()),
    outputCiphertext: v.optional(v.string()),
    outputNonce: v.optional(v.string()),
    outputKeyVersion: v.optional(v.number()),
    finishedAt: v.number(),
  },
  returns: resultOf(publicActionRunValidator),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const run = await loadOwnRun(ctx, workspace._id, args.runId);
      if (run.targetDeviceId !== device._id) throw new MeshFailure("UNAUTHORIZED");
      validateCompletion(args, Date.now(), workspace.keyVersion);
      if (!canTransition(run.status, args.status)) {
        throw new MeshFailure("CONFLICT", "The run cannot move to this status.");
      }
      await ctx.db.patch(run._id, {
        status: args.status,
        exitCode: args.exitCode,
        rejectionReason: args.rejectionReason,
        outputCiphertext: args.outputCiphertext,
        outputNonce: args.outputNonce,
        outputKeyVersion: args.outputKeyVersion,
        finishedAt: args.finishedAt,
      });
      return toPublicActionRun((await ctx.db.get(run._id)) as Doc<"actionRuns">, true);
    }),
});

/**
 * Daemon subscription: the target's own `queued` runs, oldest first (at most
 * 50). Authenticated as the target device itself; anyone else gets
 * `UNAUTHORIZED`, so a queue (with its signed params) is never readable by
 * another device through this query.
 */
export const listQueuedForTarget = query({
  args: { workspaceId: v.string(), tokenHash: v.string(), targetDeviceId: v.string() },
  returns: resultOf(v.array(publicActionRunValidator)),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      if ((device._id as string) !== args.targetDeviceId) throw new MeshFailure("UNAUTHORIZED");
      const runs = await ctx.db
        .query("actionRuns")
        .withIndex("by_target_status", (q) =>
          q.eq("targetDeviceId", device._id).eq("status", "queued"),
        )
        .take(MAX_QUEUED_RUNS_LISTED);
      return runs.map((run) => toPublicActionRun(run, true));
    }),
});

/**
 * Newest-first page of the workspace's runs (optionally one target device and
 * one status). `limit` defaults to 20 and is capped at 50; pass `nextCursor`
 * back as `cursor`. Readable by any non-revoked device of the workspace, but
 * only owner devices (and a run's own target) receive the output fields: a
 * guest or a foreign runner gets the row with `outputCiphertext`,
 * `outputNonce` and `outputKeyVersion` omitted.
 */
export const listRecent = query({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    targetDeviceId: v.optional(v.string()),
    status: v.optional(actionRunStatusValidator),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: resultOf(
    v.object({ runs: v.array(publicActionRunValidator), nextCursor: v.optional(v.string()) }),
  ),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const numItems = resolveRunPageSize(args.limit);
      let targetId: Id<"devices"> | null = null;
      if (args.targetDeviceId !== undefined) {
        const id = ctx.db.normalizeId("devices", args.targetDeviceId);
        const target = id === null ? null : await ctx.db.get(id);
        if (target === null || target.workspaceId !== workspace._id) {
          throw new MeshFailure("INVALID_ARGUMENT", "Unknown device.");
        }
        targetId = target._id;
      }
      const { status } = args;
      let page;
      try {
        const base =
          targetId === null
            ? ctx.db
                .query("actionRuns")
                .withIndex("by_workspace_issuedAt", (q) => q.eq("workspaceId", workspace._id))
            : ctx.db
                .query("actionRuns")
                .withIndex("by_target_issuedAt", (q) => q.eq("targetDeviceId", targetId));
        const ordered = base.order("desc");
        const filtered =
          status === undefined ? ordered : ordered.filter((q) => q.eq(q.field("status"), status));
        page = await filtered.paginate({ numItems, cursor: args.cursor ?? null });
      } catch {
        throw new MeshFailure("INVALID_ARGUMENT", "cursor is invalid.");
      }
      return {
        runs: page.page.map((run) => toPublicActionRun(run, canReadRunOutput(device, run))),
        ...(page.isDone ? {} : { nextCursor: page.continueCursor }),
      };
    }),
});
