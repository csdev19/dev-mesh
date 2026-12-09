import { Presence } from "@convex-dev/presence";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { mutation, query } from "./_generated/server";
import { requireDevice } from "./lib/auth";
import { attempt, MeshFailure, resultOf } from "./lib/errors";
import { rateLimiter } from "./lib/rateLimits";

/**
 * Auth-wrapped `@convex-dev/presence`. The component has no authorization of
 * its own, so none of its functions is exposed directly: every call
 * authenticates the device first and derives the room from the caller's
 * workspace (`roomId = workspaceId`, `userId = deviceId`). A caller can never
 * name a room, so another workspace's presence is unreachable. The component's
 * `roomToken` capability is never handed out: `list` reads the room by id.
 */
const presence = new Presence(components.presence);

const MAX_DEVICES = 256;
const MIN_INTERVAL_MS = 5_000;
const MAX_INTERVAL_MS = 120_000;
const DEFAULT_INTERVAL_MS = 10_000;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Keepalive for one session of the calling device (any role, `guest` included).
 * The device counts as offline 2.5 x `interval` after the last beat. Returns
 * the `sessionToken` to pass to {@link disconnect}.
 */
export const heartbeat = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    sessionId: v.string(),
    interval: v.optional(v.number()),
  },
  returns: resultOf(v.object({ sessionToken: v.string() })),
  handler: async (ctx, args) => {
    let authed;
    try {
      authed = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const interval = args.interval ?? DEFAULT_INTERVAL_MS;
      if (!SESSION_ID.test(args.sessionId)) {
        throw new MeshFailure(
          "INVALID_ARGUMENT",
          "sessionId must be 1-64 characters of [A-Za-z0-9_-].",
        );
      }
      if (!Number.isFinite(interval) || interval < MIN_INTERVAL_MS || interval > MAX_INTERVAL_MS) {
        throw new MeshFailure(
          "INVALID_ARGUMENT",
          `interval must be between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS} ms.`,
        );
      }
    } catch (error) {
      if (error instanceof MeshFailure) return { data: null, error: error.error };
      throw error;
    }
    const { device, workspace } = authed;

    // `throws: false`: a throw would roll the consumption back.
    const limit = await rateLimiter.limit(ctx, "presenceHeartbeat", {
      key: device._id,
      throws: false,
    });
    if (!limit.ok) {
      return {
        data: null,
        error: { code: "RATE_LIMITED", message: "Too many heartbeats; slow down." },
      };
    }

    return attempt(async () => {
      // Namespaced by device so two devices can never collide on, or hijack,
      // one another's session ids.
      const { sessionToken } = await presence.heartbeat(
        ctx,
        workspace._id,
        device._id,
        `${device._id}:${args.sessionId}`,
        args.interval ?? DEFAULT_INTERVAL_MS,
      );
      return { sessionToken };
    });
  },
});

/**
 * Presence of every active device of the caller's workspace, online first.
 * Revoked devices are not listed.
 */
export const list = query({
  args: { workspaceId: v.string(), tokenHash: v.string(), onlineOnly: v.optional(v.boolean()) },
  returns: resultOf(
    v.array(v.object({ deviceId: v.string(), online: v.boolean(), lastDisconnected: v.number() })),
  ),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const devices = await ctx.db
        .query("devices")
        .withIndex("by_workspace", (q) => q.eq("workspaceId", workspace._id))
        .take(MAX_DEVICES);
      const active = new Set(
        devices.filter((d) => d.revokedAt === undefined).map((d) => d._id as string),
      );
      const entries = await presence.listRoom(
        ctx,
        workspace._id,
        args.onlineOnly ?? false,
        MAX_DEVICES,
      );
      return entries
        .filter((entry) => active.has(entry.userId))
        .map((entry) => ({
          deviceId: entry.userId,
          online: entry.online,
          lastDisconnected: entry.lastDisconnected,
        }));
    }),
});

/**
 * Graceful disconnect of a session. Needs an active device AND the unguessable
 * `sessionToken` that {@link heartbeat} returned. Unknown tokens are a no-op.
 */
export const disconnect = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), sessionToken: v.string() },
  returns: resultOf(v.null()),
  handler: (ctx, args) =>
    attempt(async () => {
      await requireDevice(ctx, args.workspaceId, args.tokenHash);
      await presence.disconnect(ctx, args.sessionToken);
      return null;
    }),
});
