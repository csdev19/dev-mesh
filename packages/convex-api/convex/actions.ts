import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import {
  MAX_ACTIONS_LISTED,
  MAX_ACTIONS_PER_TARGET,
  parseActionDefinition,
  requireMatchingVersionHash,
} from "./lib/actionRules";
import { requireDevice } from "./lib/auth";
import { attempt, MeshFailure, resultOf } from "./lib/errors";
import { rateLimiter } from "./lib/rateLimits";
import { requireBase64Url } from "./lib/validation";
import { publicActionValidator, toPublicAction } from "./lib/views";
import { actionApprovalStatusValidator, actionDefinitionValidator } from "./schema";
import { ACTION_RUN_FRESHNESS_MS } from "@dev-mesh/domain/schemas";

/**
 * Synchronized action catalog (ADR 0009, three-tier authorization).
 *
 * - Tier 0: a host registers actions for ITSELF (`upsertFromHost`); they are
 *   `approved` because the host approved them locally.
 * - Tier 2: an owner editing an action of ANOTHER host (`proposeRemoteEdit`)
 *   moves it to `pending_approval` whenever a hashed field changes.
 * - Approval is decided by the target host alone (`setApprovalStatus`). Convex
 *   never grants approval on its own; the host re-verifies hashes and, for
 *   `trustOwners`, the proposer signature (Tier 3).
 *
 * Every function resolves ids inside the caller's workspace and answers a
 * missing id and a foreign id identically.
 */

const unknownAction = "Unknown action.";
const unknownDevice = "Unknown device.";

async function consumeEditBudget(ctx: MutationCtx, deviceId: Id<"devices">): Promise<void> {
  // `throws: false`: a throw would roll the consumption back.
  const limit = await rateLimiter.limit(ctx, "actionEdit", { key: deviceId, throws: false });
  if (!limit.ok) {
    throw new MeshFailure(
      "RATE_LIMITED",
      `Too many action edits; retry in ${Math.ceil(limit.retryAfter / 1000)}s.`,
    );
  }
}

/** A device of `workspaceId` (any state); identical error for missing and foreign ids. */
async function loadWorkspaceDevice(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
  deviceId: string,
): Promise<Doc<"devices">> {
  const id = ctx.db.normalizeId("devices", deviceId);
  const device = id === null ? null : await ctx.db.get(id);
  if (device === null || device.workspaceId !== workspaceId) {
    throw new MeshFailure("INVALID_ARGUMENT", unknownDevice);
  }
  return device;
}

async function loadOwnAction(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
  actionId: string,
): Promise<Doc<"actions">> {
  const id = ctx.db.normalizeId("actions", actionId);
  const action = id === null ? null : await ctx.db.get(id);
  if (action === null || action.workspaceId !== workspaceId) {
    throw new MeshFailure("INVALID_ARGUMENT", unknownAction);
  }
  return action;
}

async function countTargetActions(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
  targetDeviceId: Id<"devices">,
): Promise<number> {
  const rows = await ctx.db
    .query("actions")
    .withIndex("by_workspace_target", (q) =>
      q.eq("workspaceId", workspaceId).eq("targetDeviceId", targetDeviceId),
    )
    .take(MAX_ACTIONS_PER_TARGET + 1);
  return rows.length;
}

async function findBySlug(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
  targetDeviceId: Id<"devices">,
  slug: string,
): Promise<Doc<"actions"> | null> {
  return ctx.db
    .query("actions")
    .withIndex("by_workspace_slug", (q) =>
      q.eq("workspaceId", workspaceId).eq("targetDeviceId", targetDeviceId).eq("slug", slug),
    )
    .first();
}

/**
 * A runner or owner registers an action on ITS OWN device. The target is always
 * the caller: a device can never write the catalog of another one this way, so
 * a stolen runner token cannot plant an `approved` action on a different host.
 * The claimed `versionHash` must equal the recomputed hash. Idempotent per slug.
 */
export const upsertFromHost = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    definition: actionDefinitionValidator,
    versionHash: v.string(),
  },
  returns: resultOf(publicActionValidator),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      if (device.role === "guest") throw new MeshFailure("UNAUTHORIZED");
      await consumeEditBudget(ctx, device._id);
      const definition = parseActionDefinition(args.definition);
      const versionHash = await requireMatchingVersionHash(definition, args.versionHash);

      const existing = await findBySlug(ctx, workspace._id, device._id, definition.slug);
      if (
        existing === null &&
        (await countTargetActions(ctx, workspace._id, device._id)) >= MAX_ACTIONS_PER_TARGET
      ) {
        throw new MeshFailure("CONFLICT", "This device already has the maximum number of actions.");
      }

      const fields = {
        executable: definition.executable,
        argsTemplate: definition.argsTemplate,
        paramsSchema: definition.paramsSchema,
        cwd: definition.cwd,
        timeoutMs: definition.timeoutMs,
        slug: definition.slug,
        label: definition.label,
        description: definition.description,
        projectTag: definition.projectTag,
        presets: definition.presets,
        approvalStatus: "approved" as const,
        versionHash,
        proposedByDeviceId: device._id,
        proposerSignature: undefined,
        proposedAt: undefined,
        updatedAt: Date.now(),
      };
      let row: Doc<"actions">;
      if (existing === null) {
        const id = await ctx.db.insert("actions", {
          workspaceId: workspace._id,
          targetDeviceId: device._id,
          ...fields,
        });
        row = (await ctx.db.get(id)) as Doc<"actions">;
      } else {
        await ctx.db.patch(existing._id, fields);
        row = (await ctx.db.get(existing._id)) as Doc<"actions">;
      }
      return toPublicAction(row);
    }),
});

/**
 * Owner-only edit of an action that lives on ANOTHER device (`targetDeviceId`
 * must be a non-revoked runner or owner other than the caller). The target
 * host decides, so:
 *
 * - a brand-new action, or any change to a hashed field, becomes
 *   `pending_approval`;
 * - a change that leaves the recomputed hash unchanged (label, description,
 *   presets, tag) keeps the current status, so Tier 1 preset edits stay instant.
 *
 * `proposedAt` must be fresh and strictly newer than the stored proposal, so a
 * replayed older signed proposal cannot roll the definition back. The
 * `proposerSignature` is stored opaquely: the target host verifies it (Tier 3).
 */
export const proposeRemoteEdit = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    actionId: v.optional(v.string()),
    targetDeviceId: v.string(),
    definition: actionDefinitionValidator,
    versionHash: v.string(),
    proposerSignature: v.optional(v.string()),
    proposedAt: v.number(),
  },
  returns: resultOf(publicActionValidator),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      if (device.role !== "owner") throw new MeshFailure("UNAUTHORIZED");
      await consumeEditBudget(ctx, device._id);

      const target = await loadWorkspaceDevice(ctx, workspace._id, args.targetDeviceId);
      if (target.revokedAt !== undefined) {
        throw new MeshFailure("CONFLICT", "The target device is revoked.");
      }
      if (target.role === "guest") {
        throw new MeshFailure("INVALID_ARGUMENT", "A guest device cannot host actions.");
      }
      if (target._id === device._id) {
        throw new MeshFailure(
          "INVALID_ARGUMENT",
          "Use upsertFromHost for an action on the calling device.",
        );
      }
      const definition = parseActionDefinition(args.definition);
      const versionHash = await requireMatchingVersionHash(definition, args.versionHash);
      if (args.proposerSignature !== undefined) {
        requireBase64Url(args.proposerSignature, "proposerSignature", 256);
      }
      const now = Date.now();
      if (
        !Number.isSafeInteger(args.proposedAt) ||
        Math.abs(now - args.proposedAt) > ACTION_RUN_FRESHNESS_MS
      ) {
        throw new MeshFailure("INVALID_ARGUMENT", "proposedAt is outside the freshness window.");
      }

      let existing: Doc<"actions"> | null = null;
      if (args.actionId !== undefined) {
        existing = await loadOwnAction(ctx, workspace._id, args.actionId);
        if (existing.targetDeviceId !== target._id) {
          throw new MeshFailure("INVALID_ARGUMENT", unknownAction);
        }
        if (existing.slug !== definition.slug) {
          throw new MeshFailure("INVALID_ARGUMENT", "The slug of an existing action is immutable.");
        }
      } else if ((await findBySlug(ctx, workspace._id, target._id, definition.slug)) !== null) {
        throw new MeshFailure("CONFLICT", "An action with this slug exists; pass its actionId.");
      }
      if (
        existing !== null &&
        existing.proposedAt !== undefined &&
        args.proposedAt <= existing.proposedAt
      ) {
        throw new MeshFailure("CONFLICT", "A newer proposal was already recorded.");
      }
      if (
        existing === null &&
        (await countTargetActions(ctx, workspace._id, target._id)) >= MAX_ACTIONS_PER_TARGET
      ) {
        throw new MeshFailure("CONFLICT", "The target already has the maximum number of actions.");
      }

      const hashChanged = existing === null || existing.versionHash !== versionHash;
      const fields = {
        executable: definition.executable,
        argsTemplate: definition.argsTemplate,
        paramsSchema: definition.paramsSchema,
        cwd: definition.cwd,
        timeoutMs: definition.timeoutMs,
        slug: definition.slug,
        label: definition.label,
        description: definition.description,
        projectTag: definition.projectTag,
        presets: definition.presets,
        approvalStatus: hashChanged
          ? ("pending_approval" as const)
          : (existing as Doc<"actions">).approvalStatus,
        versionHash,
        proposedByDeviceId: device._id,
        proposerSignature: args.proposerSignature,
        proposedAt: args.proposedAt,
        updatedAt: now,
      };
      let row: Doc<"actions">;
      if (existing === null) {
        const id = await ctx.db.insert("actions", {
          workspaceId: workspace._id,
          targetDeviceId: target._id,
          ...fields,
        });
        row = (await ctx.db.get(id)) as Doc<"actions">;
      } else {
        await ctx.db.patch(existing._id, fields);
        row = (await ctx.db.get(existing._id)) as Doc<"actions">;
      }
      return toPublicAction(row);
    }),
});

/**
 * Sets the approval status. ONLY the action's own `targetDeviceId` may call
 * this: no owner, however trusted, can approve an edit for another host. The
 * caller passes the hash it reviewed; a concurrent edit makes this fail with
 * `CONFLICT` instead of approving a definition the human never saw.
 */
export const setApprovalStatus = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    actionId: v.string(),
    versionHash: v.string(),
    status: actionApprovalStatusValidator,
  },
  returns: resultOf(publicActionValidator),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const action = await loadOwnAction(ctx, workspace._id, args.actionId);
      if (action.targetDeviceId !== device._id) throw new MeshFailure("UNAUTHORIZED");
      await consumeEditBudget(ctx, device._id);
      if (action.versionHash !== args.versionHash) {
        throw new MeshFailure("CONFLICT", "The action changed since it was reviewed.");
      }
      await ctx.db.patch(action._id, { approvalStatus: args.status, updatedAt: Date.now() });
      return toPublicAction((await ctx.db.get(action._id)) as Doc<"actions">);
    }),
});

/** Every non-revoked device of the workspace may read the catalog (it holds no secrets). */
export const list = query({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    targetDeviceId: v.optional(v.string()),
  },
  returns: resultOf(v.array(publicActionValidator)),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const target =
        args.targetDeviceId === undefined
          ? null
          : await loadWorkspaceDevice(ctx, workspace._id, args.targetDeviceId);
      const rows = await ctx.db
        .query("actions")
        .withIndex("by_workspace_target", (q) =>
          target === null
            ? q.eq("workspaceId", workspace._id)
            : q.eq("workspaceId", workspace._id).eq("targetDeviceId", target._id),
        )
        .take(MAX_ACTIONS_LISTED);
      return rows.map(toPublicAction);
    }),
});

/** Deletes an action. Allowed for an owner, or for the target device itself. */
export const remove = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), actionId: v.string() },
  returns: resultOf(v.null()),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const action = await loadOwnAction(ctx, workspace._id, args.actionId);
      if (device.role !== "owner" && action.targetDeviceId !== device._id) {
        throw new MeshFailure("UNAUTHORIZED");
      }
      await consumeEditBudget(ctx, device._id);
      await ctx.db.delete(action._id);
      return null;
    }),
});
