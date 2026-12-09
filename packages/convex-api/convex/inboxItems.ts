import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type QueryCtx } from "./_generated/server";
import { requireDevice } from "./lib/auth";
import { attempt, failure, MeshFailure, resultOf } from "./lib/errors";
import {
  canManageItem,
  resolvePageSize,
  validateCiphertext,
  validateExpiry,
  validateItemId,
  validateProjectTag,
} from "./lib/inboxRules";
import { rateLimiter } from "./lib/rateLimits";
import { requireKeyVersion } from "./lib/validation";
import { publicInboxItemValidator, toPublicInboxItem } from "./lib/views";
import { inboxKindValidator } from "./schema";

/**
 * Mesh Inbox. Payloads are end-to-end encrypted by the client; this module
 * stores and routes ciphertext and never sees plaintext. Any non-revoked device
 * of the workspace may send (a `guest` web session included, as an explicit
 * manual send) and read; only the owner or the sending device may pin or delete.
 */

const unknownItem = "Unknown inbox item.";

/** Resolves an item of `workspaceId`; identical error for a missing and a foreign id. */
async function loadOwnItem(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
  itemId: string,
): Promise<Doc<"inboxItems">> {
  const id = ctx.db.normalizeId("inboxItems", itemId);
  const item = id === null ? null : await ctx.db.get(id);
  if (item === null || item.workspaceId !== workspaceId) {
    throw new MeshFailure("INVALID_ARGUMENT", unknownItem);
  }
  return item;
}

/**
 * Stores one encrypted item. `itemId` is an optional client-chosen idempotency
 * key: resending the same key to the same workspace returns the original item
 * and writes nothing. `sourceDeviceId`, when given, must be the caller.
 */
export const send = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    itemId: v.optional(v.string()),
    ciphertext: v.string(),
    nonce: v.string(),
    keyVersion: v.number(),
    kind: inboxKindValidator,
    sourceDeviceId: v.optional(v.string()),
    hasSecretWarning: v.optional(v.boolean()),
    projectTag: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
  },
  returns: resultOf(v.object({ id: v.string(), expiresAt: v.optional(v.number()) })),
  handler: async (ctx, args) => {
    // Checks first, writes last: a MeshFailure after a write would still commit.
    let authed;
    const now = Date.now();
    try {
      authed = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const { device, workspace } = authed;
      if (args.sourceDeviceId !== undefined && args.sourceDeviceId !== (device._id as string)) {
        throw new MeshFailure("INVALID_ARGUMENT", "sourceDeviceId must be the sending device.");
      }
      validateCiphertext(args.ciphertext, args.nonce);
      requireKeyVersion(args.keyVersion);
      if (args.keyVersion > workspace.keyVersion) {
        throw new MeshFailure("INVALID_ARGUMENT", "keyVersion is newer than the workspace key.");
      }
      if (args.itemId !== undefined) validateItemId(args.itemId);
      if (args.projectTag !== undefined) validateProjectTag(args.projectTag);
      if (args.expiresAt !== undefined) validateExpiry(args.expiresAt, now);
    } catch (error) {
      if (error instanceof MeshFailure) return failure(error.error.code, error.error.message);
      throw error;
    }
    const { device, workspace } = authed;

    // `throws: false`: a throw would roll the consumption back.
    const limit = await rateLimiter.limit(ctx, "inboxSend", { key: device._id, throws: false });
    if (!limit.ok) {
      return failure(
        "RATE_LIMITED",
        `Too many sends; retry in ${Math.ceil(limit.retryAfter / 1000)}s.`,
      );
    }

    return attempt(async () => {
      if (args.itemId !== undefined) {
        const existing = await ctx.db
          .query("inboxItems")
          .withIndex("by_workspace_clientItemId", (q) =>
            q.eq("workspaceId", workspace._id).eq("clientItemId", args.itemId),
          )
          .first();
        if (existing !== null) {
          return {
            id: existing._id as string,
            ...(existing.expiresAt !== undefined ? { expiresAt: existing.expiresAt } : {}),
          };
        }
      }

      const id = await ctx.db.insert("inboxItems", {
        workspaceId: workspace._id,
        sourceDeviceId: device._id,
        keyVersion: args.keyVersion,
        ciphertext: args.ciphertext,
        nonce: args.nonce,
        ciphertextSize: args.ciphertext.length,
        kind: args.kind,
        hasSecretWarning: args.hasSecretWarning ?? false,
        ...(args.projectTag !== undefined ? { projectTag: args.projectTag } : {}),
        pinned: false,
        ...(args.itemId !== undefined ? { clientItemId: args.itemId } : {}),
        ...(args.expiresAt !== undefined ? { expiresAt: args.expiresAt } : {}),
        createdAt: now,
      });
      if (args.expiresAt !== undefined) {
        await ctx.scheduler.runAt(args.expiresAt, internal.inboxItems.deleteIfExpired, {
          itemId: id,
        });
      }
      return {
        id: id as string,
        ...(args.expiresAt !== undefined ? { expiresAt: args.expiresAt } : {}),
      };
    });
  },
});

/**
 * Newest-first page of the caller's workspace inbox. `limit` defaults to 20 and
 * is capped at 50; pass `nextCursor` back as `cursor` for the next page.
 */
export const list = query({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: resultOf(
    v.object({ items: v.array(publicInboxItemValidator), nextCursor: v.optional(v.string()) }),
  ),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const numItems = resolvePageSize(args.limit);
      let page;
      try {
        page = await ctx.db
          .query("inboxItems")
          .withIndex("by_workspace_createdAt", (q) => q.eq("workspaceId", workspace._id))
          .order("desc")
          .paginate({ numItems, cursor: args.cursor ?? null });
      } catch {
        throw new MeshFailure("INVALID_ARGUMENT", "cursor is invalid.");
      }
      return {
        items: page.page.map(toPublicInboxItem),
        ...(page.isDone ? {} : { nextCursor: page.continueCursor }),
      };
    }),
});

/**
 * Flips `pinned` (owner or the sending device). Pinning keeps an item past its
 * `expiresAt`; unpinning an item that carries one re-arms its expiry.
 */
export const togglePin = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), itemId: v.string() },
  returns: resultOf(v.object({ pinned: v.boolean() })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const item = await loadOwnItem(ctx, workspace._id, args.itemId);
      if (!canManageItem(device, item)) throw new MeshFailure("UNAUTHORIZED");

      const pinned = !item.pinned;
      await ctx.db.patch(item._id, { pinned });
      if (!pinned && item.expiresAt !== undefined) {
        await ctx.scheduler.runAt(item.expiresAt, internal.inboxItems.deleteIfExpired, {
          itemId: item._id,
        });
      }
      return { pinned };
    }),
});

/** Deletes an item (owner or the sending device), pinned or not. */
export const remove = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), itemId: v.string() },
  returns: resultOf(v.null()),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const item = await loadOwnItem(ctx, workspace._id, args.itemId);
      if (!canManageItem(device, item)) throw new MeshFailure("UNAUTHORIZED");
      await ctx.db.delete(item._id);
      return null;
    }),
});

/** Scheduled at `expiresAt`. A no-op for a missing, pinned, non-expiring or not-yet-due item. */
export const deleteIfExpired = internalMutation({
  args: { itemId: v.id("inboxItems") },
  handler: async (ctx, { itemId }) => {
    const item = await ctx.db.get(itemId);
    if (item === null || item.pinned) return;
    if (item.expiresAt === undefined || item.expiresAt > Date.now()) return;
    await ctx.db.delete(itemId);
  },
});
