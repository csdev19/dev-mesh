import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { requireDevice } from "./lib/auth";
import {
  activeDeviceIds,
  isRefreshThrottled,
  MAX_DIRECTORY_LISTED,
  MAX_SESSIONS_PER_DEVICE,
  requireHostDevice,
  requireSnapshotShape,
  resolveDeviceFilter,
  staleCutoff,
  validateSession,
} from "./lib/dataPlaneRules";
import { attempt, resultOf } from "./lib/errors";
import { publicSessionValidator, toPublicSession } from "./lib/views";
import { directoryTransportValidator } from "./schema";

/**
 * tmux session directory (ADR 0006). Convex stores only the POINTER to a
 * session (`wss://` endpoint, transport, counters): the PTY stream itself
 * flows over Tailscale Serve or the E2EE relay and never touches Convex.
 *
 * Only the owning device writes its rows (there is no `deviceId` argument),
 * and guests, which install no daemon, cannot publish at all.
 */

const sessionInputValidator = v.object({
  tmuxName: v.string(),
  windows: v.number(),
  attachedClients: v.number(),
  transport: directoryTransportValidator,
  endpointUrl: v.string(),
});

/**
 * Atomically replaces the calling device's session directory with `sessions`
 * (its current tmux list): new names are inserted, changed ones patched, and
 * names absent from the snapshot are deleted. An unchanged row refreshed less
 * than 30 s ago is left untouched. An empty snapshot clears the directory.
 * At most 64 sessions per device, unique by `tmuxName`.
 */
export const replaceForDevice = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    sessions: v.array(sessionInputValidator),
  },
  returns: resultOf(v.object({ count: v.number(), removed: v.number() })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireHostDevice(ctx, args.workspaceId, args.tokenHash);
      requireSnapshotShape(
        args.sessions.map((s) => s.tmuxName),
        MAX_SESSIONS_PER_DEVICE,
        "sessions",
      );
      for (const session of args.sessions) validateSession(session);

      const existing = await ctx.db
        .query("sessions")
        .withIndex("by_workspace_device", (q) =>
          q.eq("workspaceId", workspace._id).eq("deviceId", device._id),
        )
        .take(MAX_SESSIONS_PER_DEVICE + 1);
      const byName = new Map<string, Doc<"sessions">>();
      const duplicates: Doc<"sessions">[] = [];
      for (const row of existing) {
        if (byName.has(row.tmuxName)) duplicates.push(row);
        else byName.set(row.tmuxName, row);
      }

      const now = Date.now();
      let removed = 0;
      for (const row of duplicates) {
        await ctx.db.delete(row._id);
        removed += 1;
      }
      const wanted = new Set(args.sessions.map((s) => s.tmuxName));
      for (const [name, row] of byName) {
        if (!wanted.has(name)) {
          await ctx.db.delete(row._id);
          removed += 1;
        }
      }
      for (const session of args.sessions) {
        const row = byName.get(session.tmuxName);
        if (row === undefined) {
          await ctx.db.insert("sessions", {
            workspaceId: workspace._id,
            deviceId: device._id,
            ...session,
            updatedAt: now,
          });
          continue;
        }
        const unchanged =
          row.windows === session.windows &&
          row.attachedClients === session.attachedClients &&
          row.transport === session.transport &&
          row.endpointUrl === session.endpointUrl;
        if (unchanged && isRefreshThrottled(row.updatedAt, now)) continue;
        await ctx.db.patch(row._id, { ...session, updatedAt: now });
      }
      return { count: args.sessions.length, removed };
    }),
});

/** Removes every session row of the calling device (daemon shutdown). Idempotent. */
export const clearForDevice = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string() },
  returns: resultOf(v.object({ removed: v.number() })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireHostDevice(ctx, args.workspaceId, args.tokenHash);
      const rows = await ctx.db
        .query("sessions")
        .withIndex("by_workspace_device", (q) =>
          q.eq("workspaceId", workspace._id).eq("deviceId", device._id),
        )
        .take(MAX_SESSIONS_PER_DEVICE + 1);
      for (const row of rows) await ctx.db.delete(row._id);
      return { removed: rows.length };
    }),
});

/**
 * Sessions of the caller's workspace, from non-revoked devices only. Any
 * non-revoked device (guests included) may read. Rows not refreshed for 2
 * minutes are hidden unless `includeStale`. Optional `deviceId` narrows to one
 * device; a missing or foreign id fails identically (`Unknown device.`).
 * Sorted by device then name; at most 500 rows.
 */
export const list = query({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    deviceId: v.optional(v.string()),
    includeStale: v.optional(v.boolean()),
  },
  returns: resultOf(v.array(publicSessionValidator)),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const deviceId = await resolveDeviceFilter(ctx, workspace._id, args.deviceId);
      const active = await activeDeviceIds(ctx, workspace._id);
      const cutoff = staleCutoff(Date.now());
      const includeStale = args.includeStale ?? false;

      const rows =
        deviceId !== undefined
          ? await ctx.db
              .query("sessions")
              .withIndex("by_workspace_device", (q) =>
                q.eq("workspaceId", workspace._id).eq("deviceId", deviceId),
              )
              .take(MAX_SESSIONS_PER_DEVICE)
          : await ctx.db
              .query("sessions")
              .withIndex("by_workspace_updatedAt", (q) =>
                includeStale
                  ? q.eq("workspaceId", workspace._id)
                  : q.eq("workspaceId", workspace._id).gt("updatedAt", cutoff),
              )
              .order("desc")
              .take(MAX_DIRECTORY_LISTED);

      return rows
        .filter((row) => active.has(row.deviceId) && (includeStale || row.updatedAt > cutoff))
        .map(toPublicSession)
        .sort(
          (a, b) => a.deviceId.localeCompare(b.deviceId) || a.tmuxName.localeCompare(b.tmuxName),
        );
    }),
});
