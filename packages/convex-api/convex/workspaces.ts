import { v } from "convex/values";
import { mutation, query } from "./_generated/server";
import { isTokenHashTaken, requireDevice } from "./lib/auth";
import { attempt, failure, MeshFailure, resultOf } from "./lib/errors";
import { rateLimiter } from "./lib/rateLimits";
import { requireSha256Hex, validateDeviceInfo } from "./lib/validation";
import { deviceInfoFields } from "./schema";
import {
  publicDeviceValidator,
  toPublicDevice,
  toWorkspaceRecord,
  workspaceRecordValidator,
} from "./lib/views";

/**
 * Bootstraps a workspace and its first `owner` device. Unauthenticated by
 * nature (there is no device yet), so it is rate limited. The client sends
 * only hashes: `workspaceHash` and `tokenHash`.
 */
export const create = mutation({
  args: {
    workspaceHash: v.string(),
    name: v.string(),
    device: v.object({
      ...deviceInfoFields,
      exchangePublicKey: v.optional(v.string()),
    }),
    tokenHash: v.string(),
  },
  returns: resultOf(
    v.object({ workspace: workspaceRecordValidator, device: publicDeviceValidator }),
  ),
  handler: async (ctx, args) => {
    // Checks first, writes last: a MeshFailure after a write would still commit.
    let checked;
    try {
      requireSha256Hex(args.workspaceHash, "workspaceHash");
      requireSha256Hex(args.tokenHash, "tokenHash");
      const name = args.name.trim();
      if (name.length === 0 || name.length > 64) {
        throw new MeshFailure("INVALID_ARGUMENT", "Workspace name must be 1-64 characters.");
      }
      checked = { name, device: validateDeviceInfo(args.device) };
    } catch (error) {
      if (error instanceof MeshFailure) return failure(error.error.code, error.error.message);
      throw error;
    }

    // `throws: false`: a throw would roll the consumption back.
    const limit = await rateLimiter.limit(ctx, "workspaceCreate", { throws: false });
    if (!limit.ok) {
      return failure(
        "PAIRING_LOCKED",
        `Too many workspaces created; retry in ${Math.ceil(limit.retryAfter / 1000)}s.`,
      );
    }

    return attempt(async () => {
      const taken = await ctx.db
        .query("workspaces")
        .withIndex("by_workspaceHash", (q) => q.eq("workspaceHash", args.workspaceHash))
        .first();
      if (taken !== null) {
        throw new MeshFailure("CONFLICT", "A workspace with this hash already exists.");
      }
      if (await isTokenHashTaken(ctx, args.tokenHash)) {
        throw new MeshFailure("CONFLICT", "This device token is already in use.");
      }

      const now = Date.now();
      const workspaceId = await ctx.db.insert("workspaces", {
        workspaceHash: args.workspaceHash,
        name: checked.name,
        keyVersion: 1,
        createdAt: now,
      });
      const deviceId = await ctx.db.insert("devices", {
        workspaceId,
        ...checked.device,
        role: "owner",
        tokenHash: args.tokenHash,
        keyVersion: 1,
        createdAt: now,
      });
      const workspace = await ctx.db.get(workspaceId);
      const device = await ctx.db.get(deviceId);
      if (workspace === null || device === null) throw new Error("Insert vanished.");
      return { workspace: toWorkspaceRecord(workspace), device: toPublicDevice(device) };
    });
  },
});

/** Auth-gated read of the caller's own workspace. Any active device may read. */
export const get = query({
  args: { workspaceId: v.string(), tokenHash: v.string() },
  returns: resultOf(workspaceRecordValidator),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      return toWorkspaceRecord(workspace);
    }),
});
