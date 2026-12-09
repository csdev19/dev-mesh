import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type MutationCtx } from "./_generated/server";
import { requireDevice } from "./lib/auth";
import {
  activeDeviceIds,
  isRefreshThrottled,
  MAX_DIRECTORY_LISTED,
  MAX_PREVIEWS_PER_DEVICE,
  requireHostDevice,
  requireLocalPort,
  requireSnapshotShape,
  resolveDeviceFilter,
  staleCutoff,
  validatePreview,
} from "./lib/dataPlaneRules";
import { attempt, MeshFailure, resultOf } from "./lib/errors";
import { publicPreviewValidator, toPublicPreview } from "./lib/views";
import { directoryTransportValidator } from "./schema";

/**
 * Web preview directory (ADR 0006): pointers to local ports a host exposed over
 * Tailscale Serve or the E2EE relay. No HTTP body ever enters Convex. Only the
 * owning device writes its rows; guests cannot publish.
 */

const previewInputValidator = v.object({
  localPort: v.number(),
  label: v.string(),
  projectTag: v.optional(v.string()),
  transport: directoryTransportValidator,
  httpsUrl: v.string(),
  active: v.optional(v.boolean()),
});

type PreviewArg = {
  localPort: number;
  label: string;
  projectTag?: string | undefined;
  transport: "tailscale_serve" | "e2ee_relay";
  httpsUrl: string;
  active?: boolean | undefined;
};

function fieldsOf(preview: PreviewArg) {
  return {
    localPort: preview.localPort,
    label: preview.label,
    projectTag: preview.projectTag,
    transport: preview.transport,
    httpsUrl: preview.httpsUrl,
    active: preview.active ?? true,
  };
}

function isUnchanged(row: Doc<"previews">, preview: PreviewArg): boolean {
  const next = fieldsOf(preview);
  return (
    row.label === next.label &&
    row.projectTag === next.projectTag &&
    row.transport === next.transport &&
    row.httpsUrl === next.httpsUrl &&
    row.active === next.active
  );
}

async function loadOwnRows(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  deviceId: Id<"devices">,
): Promise<Doc<"previews">[]> {
  return ctx.db
    .query("previews")
    .withIndex("by_workspace_device", (q) =>
      q.eq("workspaceId", workspaceId).eq("deviceId", deviceId),
    )
    .take(MAX_PREVIEWS_PER_DEVICE + 1);
}

/**
 * Publishes or refreshes ONE preview of the calling device, keyed by
 * `localPort`. Idempotent; an unchanged row refreshed less than 30 s ago is not
 * rewritten. `active` defaults to true. Inactive rows still count toward the
 * 32-per-device cap.
 */
export const upsert = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), preview: previewInputValidator },
  returns: resultOf(publicPreviewValidator),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireHostDevice(ctx, args.workspaceId, args.tokenHash);
      validatePreview(args.preview);

      const rows = await loadOwnRows(ctx, workspace._id, device._id);
      const existing = rows.find((row) => row.localPort === args.preview.localPort);
      const now = Date.now();
      if (existing === undefined) {
        if (rows.length >= MAX_PREVIEWS_PER_DEVICE) {
          throw new MeshFailure(
            "CONFLICT",
            "This device already has the maximum number of previews.",
          );
        }
        const id = await ctx.db.insert("previews", {
          workspaceId: workspace._id,
          deviceId: device._id,
          ...fieldsOf(args.preview),
          updatedAt: now,
        });
        return toPublicPreview((await ctx.db.get(id)) as Doc<"previews">);
      }
      if (isUnchanged(existing, args.preview) && isRefreshThrottled(existing.updatedAt, now)) {
        return toPublicPreview(existing);
      }
      await ctx.db.patch(existing._id, { ...fieldsOf(args.preview), updatedAt: now });
      return toPublicPreview((await ctx.db.get(existing._id)) as Doc<"previews">);
    }),
});

/**
 * Marks the calling device's preview on `localPort` as inactive (the port was
 * unexposed) without deleting it. Idempotent; an unknown port answers
 * `INVALID_ARGUMENT` ("Unknown preview.").
 */
export const deactivate = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), localPort: v.number() },
  returns: resultOf(publicPreviewValidator),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireHostDevice(ctx, args.workspaceId, args.tokenHash);
      requireLocalPort(args.localPort);
      const rows = await loadOwnRows(ctx, workspace._id, device._id);
      const existing = rows.find((row) => row.localPort === args.localPort);
      if (existing === undefined) throw new MeshFailure("INVALID_ARGUMENT", "Unknown preview.");
      if (existing.active) {
        await ctx.db.patch(existing._id, { active: false, updatedAt: Date.now() });
      }
      return toPublicPreview((await ctx.db.get(existing._id)) as Doc<"previews">);
    }),
});

/**
 * Atomically replaces the calling device's preview directory with `previews`:
 * new ports inserted, changed ones patched, ports absent from the snapshot
 * deleted. At most 32, unique by `localPort`. An empty snapshot clears it.
 */
export const replaceForDevice = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    previews: v.array(previewInputValidator),
  },
  returns: resultOf(v.object({ count: v.number(), removed: v.number() })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireHostDevice(ctx, args.workspaceId, args.tokenHash);
      requireSnapshotShape(
        args.previews.map((p) => p.localPort),
        MAX_PREVIEWS_PER_DEVICE,
        "previews",
      );
      for (const preview of args.previews) validatePreview(preview);

      const existing = await loadOwnRows(ctx, workspace._id, device._id);
      const byPort = new Map<number, Doc<"previews">>();
      let removed = 0;
      const now = Date.now();
      const wanted = new Set(args.previews.map((p) => p.localPort));
      for (const row of existing) {
        if (byPort.has(row.localPort) || !wanted.has(row.localPort)) {
          await ctx.db.delete(row._id);
          removed += 1;
        } else {
          byPort.set(row.localPort, row);
        }
      }
      for (const preview of args.previews) {
        const row = byPort.get(preview.localPort);
        if (row === undefined) {
          await ctx.db.insert("previews", {
            workspaceId: workspace._id,
            deviceId: device._id,
            ...fieldsOf(preview),
            updatedAt: now,
          });
        } else if (!(isUnchanged(row, preview) && isRefreshThrottled(row.updatedAt, now))) {
          await ctx.db.patch(row._id, { ...fieldsOf(preview), updatedAt: now });
        }
      }
      return { count: args.previews.length, removed };
    }),
});

/** Removes every preview row of the calling device (daemon shutdown). Idempotent. */
export const clearForDevice = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string() },
  returns: resultOf(v.object({ removed: v.number() })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireHostDevice(ctx, args.workspaceId, args.tokenHash);
      const rows = await loadOwnRows(ctx, workspace._id, device._id);
      for (const row of rows) await ctx.db.delete(row._id);
      return { removed: rows.length };
    }),
});

/**
 * Previews of the caller's workspace, from non-revoked devices only. Any
 * non-revoked device (guests included) may read. Hidden by default: inactive
 * rows (`includeInactive`) and rows not refreshed for 2 minutes
 * (`includeStale`). Optional `deviceId` narrows to one device; a missing or
 * foreign id fails identically. Sorted by device then port; at most 500 rows.
 */
export const list = query({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    deviceId: v.optional(v.string()),
    includeStale: v.optional(v.boolean()),
    includeInactive: v.optional(v.boolean()),
  },
  returns: resultOf(v.array(publicPreviewValidator)),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireDevice(ctx, args.workspaceId, args.tokenHash);
      const deviceId = await resolveDeviceFilter(ctx, workspace._id, args.deviceId);
      const active = await activeDeviceIds(ctx, workspace._id);
      const cutoff = staleCutoff(Date.now());
      const includeStale = args.includeStale ?? false;
      const includeInactive = args.includeInactive ?? false;

      const rows =
        deviceId !== undefined
          ? await ctx.db
              .query("previews")
              .withIndex("by_workspace_device", (q) =>
                q.eq("workspaceId", workspace._id).eq("deviceId", deviceId),
              )
              .take(MAX_PREVIEWS_PER_DEVICE)
          : await ctx.db
              .query("previews")
              .withIndex("by_workspace_updatedAt", (q) =>
                includeStale
                  ? q.eq("workspaceId", workspace._id)
                  : q.eq("workspaceId", workspace._id).gt("updatedAt", cutoff),
              )
              .order("desc")
              .take(MAX_DIRECTORY_LISTED);

      return rows
        .filter(
          (row) =>
            active.has(row.deviceId) &&
            (includeStale || row.updatedAt > cutoff) &&
            (includeInactive || row.active),
        )
        .map(toPublicPreview)
        .sort((a, b) => a.deviceId.localeCompare(b.deviceId) || a.localPort - b.localPort);
    }),
});
