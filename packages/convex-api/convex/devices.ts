import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { requireDevice, requireOwner } from "./lib/auth";
import { deleteDeviceDirectory } from "./lib/dataPlaneRules";
import { attempt, MeshFailure, resultOf } from "./lib/errors";
import { decideTelemetry, toSnapshot, validateTelemetry } from "./lib/telemetryRules";
import { requireKeyVersion, requireSealed } from "./lib/validation";
import { publicDeviceValidator, toPublicDevice } from "./lib/views";

const MAX_DEVICES = 256;

/** Every device of the caller's workspace, revoked ones included (`revokedAt`). */
export const list = query({
  args: { workspaceId: v.string(), tokenHash: v.string() },
  returns: resultOf(v.array(publicDeviceValidator)),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const devices = await ctx.db
        .query("devices")
        .withIndex("by_workspace", (q) => q.eq("workspaceId", workspace._id))
        .take(MAX_DEVICES);
      return devices.map(toPublicDevice);
    }),
});

/**
 * Owner-only. Sets `revokedAt`: the device's token is rejected on its very
 * next call. Idempotent. The last active owner cannot be revoked, and live
 * pairing sessions opened by the revoked device are cancelled. Its published
 * session and preview directory rows are deleted.
 */
export const revoke = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), deviceId: v.string() },
  returns: resultOf(v.null()),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireOwner(ctx, args.workspaceId, args.tokenHash);
      const targetId = ctx.db.normalizeId("devices", args.deviceId);
      const target = targetId === null ? null : await ctx.db.get(targetId);
      if (target === null || target.workspaceId !== workspace._id) {
        throw new MeshFailure("INVALID_ARGUMENT", "Unknown device.");
      }
      if (target.revokedAt !== undefined) return null;

      const devices = await ctx.db
        .query("devices")
        .withIndex("by_workspace", (q) => q.eq("workspaceId", workspace._id))
        .take(MAX_DEVICES);
      const otherActiveOwners = devices.filter(
        (d) => d._id !== target._id && d.role === "owner" && d.revokedAt === undefined,
      );
      if (target.role === "owner" && otherActiveOwners.length === 0) {
        throw new MeshFailure("CONFLICT", "The last active owner cannot be revoked.");
      }

      const now = Date.now();
      await ctx.db.patch(target._id, { revokedAt: now, pendingKey: undefined });
      // Its session and preview pointers must not outlive it.
      await deleteDeviceDirectory(ctx, workspace._id, target._id);
      for (const status of ["open", "pending"] as const) {
        const sessions = await ctx.db
          .query("pairingSessions")
          .withIndex("by_workspace_status", (q) =>
            q.eq("workspaceId", workspace._id).eq("status", status),
          )
          .collect();
        for (const session of sessions) {
          if (session.createdByDeviceId === target._id) {
            await ctx.db.patch(session._id, { status: "cancelled", pendingDevice: undefined });
          }
        }
      }
      return null;
    }),
});

/**
 * Key-rotation bookkeeping.
 *
 * - Owner bumping the workspace (`keyVersion === workspace.keyVersion + 1`):
 *   `sealedKeys` must hold exactly one entry per OTHER active device
 *   (`encryptedWorkspaceKey` sealed to its `exchangePublicKey`). They are
 *   stored on the devices for pickup via `getMyEncryptedKey`; the workspace
 *   and the caller move to the new version in the same transaction.
 * - Any device acknowledging a version it now holds
 *   (`device.keyVersion <= keyVersion <= workspace.keyVersion`): records it
 *   and clears its pending sealed key.
 */
export const updateKeyVersion = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    keyVersion: v.number(),
    sealedKeys: v.optional(
      v.array(v.object({ deviceId: v.string(), encryptedWorkspaceKey: v.string() })),
    ),
  },
  returns: resultOf(v.object({ keyVersion: v.number() })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      requireKeyVersion(args.keyVersion);

      if (args.keyVersion === workspace.keyVersion + 1) {
        if (device.role !== "owner") throw new MeshFailure("UNAUTHORIZED");
        const sealed = args.sealedKeys ?? [];
        const devices = await ctx.db
          .query("devices")
          .withIndex("by_workspace", (q) => q.eq("workspaceId", workspace._id))
          .take(MAX_DEVICES);
        const others = devices.filter((d) => d._id !== device._id && d.revokedAt === undefined);

        const byDevice = new Map<string, string>();
        for (const entry of sealed) {
          requireSealed(entry.encryptedWorkspaceKey, "encryptedWorkspaceKey");
          if (byDevice.has(entry.deviceId)) {
            throw new MeshFailure("INVALID_ARGUMENT", "Duplicate deviceId in sealedKeys.");
          }
          byDevice.set(entry.deviceId, entry.encryptedWorkspaceKey);
        }
        if (byDevice.size !== others.length || others.some((d) => !byDevice.has(d._id))) {
          throw new MeshFailure(
            "INVALID_ARGUMENT",
            "sealedKeys must contain exactly one entry for every other active device.",
          );
        }

        await ctx.db.patch(workspace._id, { keyVersion: args.keyVersion });
        await ctx.db.patch(device._id, { keyVersion: args.keyVersion, pendingKey: undefined });
        for (const other of others) {
          await ctx.db.patch(other._id as Id<"devices">, {
            pendingKey: {
              keyVersion: args.keyVersion,
              encryptedWorkspaceKey: byDevice.get(other._id) as string,
            },
          });
        }
        return { keyVersion: args.keyVersion };
      }

      if (args.sealedKeys !== undefined && args.sealedKeys.length > 0) {
        throw new MeshFailure("INVALID_ARGUMENT", "sealedKeys are only accepted when rotating.");
      }
      if (args.keyVersion < device.keyVersion || args.keyVersion > workspace.keyVersion) {
        throw new MeshFailure("INVALID_ARGUMENT", "keyVersion is outside the allowed range.");
      }
      const pendingCleared =
        device.pendingKey !== undefined && args.keyVersion >= device.pendingKey.keyVersion;
      await ctx.db.patch(device._id, {
        keyVersion: args.keyVersion,
        ...(pendingCleared ? { pendingKey: undefined } : {}),
      });
      return { keyVersion: args.keyVersion };
    }),
});

/**
 * The calling device's own re-sealed `workspaceKey` after a rotation, or
 * `null` when none is waiting. Only ever returns the caller's row.
 */
export const getMyEncryptedKey = query({
  args: { workspaceId: v.string(), tokenHash: v.string() },
  returns: resultOf(
    v.union(v.object({ keyVersion: v.number(), encryptedWorkspaceKey: v.string() }), v.null()),
  ),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      return device.pendingKey ?? null;
    }),
});

/**
 * Owner/runner only (a `guest` web session never reports load). Writes the
 * caller's own `telemetry` snapshot, throttled server-side: at most one write
 * per 25 s, and none for an unchanged sample until 120 s have passed. A skipped
 * sample is a success with `updated: false`, so clients simply keep going.
 */
export const updateTelemetry = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    telemetry: v.object({
      cpuPct: v.number(),
      memPct: v.number(),
      gpu: v.optional(v.object({ utilPct: v.optional(v.number()) })),
      tailscaleHost: v.optional(v.string()),
      activeRuns: v.number(),
    }),
  },
  returns: resultOf(v.object({ updated: v.boolean() })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      if (device.role === "guest") throw new MeshFailure("UNAUTHORIZED");
      validateTelemetry(args.telemetry);

      const snapshot = toSnapshot(args.telemetry, Date.now());
      const hostChanged =
        args.telemetry.tailscaleHost !== undefined &&
        args.telemetry.tailscaleHost !== device.tailscaleHost;
      if (decideTelemetry(device.telemetry, snapshot, hostChanged) !== "write") {
        return { updated: false };
      }
      await ctx.db.patch(device._id, {
        telemetry: snapshot,
        ...(hostChanged ? { tailscaleHost: args.telemetry.tailscaleHost } : {}),
      });
      return { updated: true };
    }),
});
