import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { isTokenHashTaken, requireOwner } from "./lib/auth";
import { attempt, failure, MeshFailure, resultOf, success } from "./lib/errors";
import {
  PAIRING_TTL_MS,
  SECRET_RETENTION_MS,
  applyFailedAttempt,
  decidePurge,
  decideSubmit,
  effectiveStatus,
  shouldExpire,
} from "./lib/pairingRules";
import { rateLimiter } from "./lib/rateLimits";
import { isSha256Hex, requireSealed, requireSha256Hex, validateDeviceInfo } from "./lib/validation";
import {
  deviceInfoFields,
  pairingStatusValidator,
  pendingDeviceValidator,
  roleValidator,
} from "./schema";

const sessionIdMessage = "Unknown pairing session.";

/** Resolves a session id belonging to `workspaceId`; identical error for missing and foreign. */
async function loadOwnSession(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
  sessionId: string,
): Promise<Doc<"pairingSessions">> {
  const id = ctx.db.normalizeId("pairingSessions", sessionId);
  const session = id === null ? null : await ctx.db.get(id);
  if (session === null || session.workspaceId !== workspaceId) {
    throw new MeshFailure("INVALID_ARGUMENT", sessionIdMessage);
  }
  return session;
}

/** Joining-device access: the session id plus the hash of the code it was opened with. */
async function loadJoinerSession(
  ctx: QueryCtx,
  sessionId: string,
  codeHash: string,
): Promise<Doc<"pairingSessions">> {
  const id = ctx.db.normalizeId("pairingSessions", sessionId);
  const session = id === null || !isSha256Hex(codeHash) ? null : await ctx.db.get(id);
  if (session === null || session.codeHash !== codeHash) throw new MeshFailure("UNAUTHORIZED");
  return session;
}

/**
 * Owner-only. Opens a 5-minute window for `codeHash` (`SHA-256(code)`; the raw
 * code is never sent). Supersedes any live session of the workspace and
 * schedules `expireSession` at `expiresAt`.
 */
export const open = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), codeHash: v.string() },
  returns: resultOf(v.object({ sessionId: v.string(), expiresAt: v.number() })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { device, workspace } = await requireOwner(ctx, args.workspaceId, args.tokenHash);
      requireSha256Hex(args.codeHash, "codeHash");
      const now = Date.now();

      const live: Doc<"pairingSessions">[] = [];
      for (const status of ["open", "pending"] as const) {
        live.push(
          ...(await ctx.db
            .query("pairingSessions")
            .withIndex("by_workspace_status", (q) =>
              q.eq("workspaceId", workspace._id).eq("status", status),
            )
            .collect()),
        );
      }
      const superseded = new Set(live.map((s) => s._id));

      const sameCode = await ctx.db
        .query("pairingSessions")
        .withIndex("by_codeHash", (q) => q.eq("codeHash", args.codeHash))
        .collect();
      const collides = sameCode.some(
        (s) =>
          !superseded.has(s._id) &&
          (s.status === "approved" ||
            effectiveStatus(s, now) === "open" ||
            effectiveStatus(s, now) === "pending"),
      );
      if (collides) {
        throw new MeshFailure(
          "CONFLICT",
          "This pairing code is already in use; generate a new one.",
        );
      }

      for (const session of live) {
        await ctx.db.patch(session._id, { status: "cancelled", pendingDevice: undefined });
      }
      const expiresAt = now + PAIRING_TTL_MS;
      const sessionId = await ctx.db.insert("pairingSessions", {
        workspaceId: workspace._id,
        createdByDeviceId: device._id,
        codeHash: args.codeHash,
        status: "open",
        failedAttempts: 0,
        expiresAt,
        createdAt: now,
      });
      await ctx.scheduler.runAt(expiresAt, internal.pairingSessions.expireSession, { sessionId });
      return { sessionId: sessionId as string, expiresAt };
    }),
});

/** Counts one wrong guess against every open session; the 5th cancels it. */
async function recordWrongCode(ctx: MutationCtx, now: number): Promise<void> {
  const open = await ctx.db
    .query("pairingSessions")
    .withIndex("by_status", (q) => q.eq("status", "open"))
    .collect();
  for (const session of open) {
    if (effectiveStatus(session, now) !== "open") continue;
    const next = applyFailedAttempt(session.failedAttempts);
    await ctx.db.patch(session._id, {
      failedAttempts: next.failedAttempts,
      ...(next.cancel ? { status: "cancelled" as const, pendingDevice: undefined } : {}),
    });
  }
}

/**
 * Unauthenticated and rate limited. Moves a matching open session to
 * `pending`. Failures are RETURNED, never thrown: wrong-code counting and the
 * rate-limit consumption are writes that a throw would roll back.
 * Errors: PAIRING_CLOSED, PAIRING_EXPIRED, PAIRING_LOCKED (also when rate limited).
 */
export const submitRequest = mutation({
  args: {
    codeHash: v.string(),
    device: v.object({
      ...deviceInfoFields,
      exchangePublicKey: v.string(),
    }),
  },
  returns: resultOf(
    v.object({
      sessionId: v.string(),
      owner: v.object({ deviceId: v.string(), name: v.string(), signPublicKey: v.string() }),
    }),
  ),
  handler: async (ctx, args) => {
    let device;
    try {
      requireSha256Hex(args.codeHash, "codeHash");
      device = validateDeviceInfo(args.device);
    } catch (error) {
      if (error instanceof MeshFailure) return failure(error.error.code, error.error.message);
      throw error;
    }

    const limit = await rateLimiter.limit(ctx, "pairingSubmit", { throws: false });
    if (!limit.ok) {
      return failure(
        "PAIRING_LOCKED",
        `Too many pairing attempts; retry in ${Math.ceil(limit.retryAfter / 1000)}s.`,
      );
    }

    const now = Date.now();
    const session = await ctx.db
      .query("pairingSessions")
      .withIndex("by_codeHash", (q) => q.eq("codeHash", args.codeHash))
      .order("desc")
      .first();
    const decision = decideSubmit(session, now);

    if (decision.kind === "accept" && session !== null) {
      // The owner identity comes from the device row that opened the session,
      // never from the caller. It is untrusted by the joiner until the humans
      // compare the SAS, which covers this name and key.
      const owner = await ctx.db.get(session.createdByDeviceId);
      if (owner === null || owner.revokedAt !== undefined) return failure("PAIRING_CLOSED");
      await ctx.db.patch(session._id, { status: "pending", pendingDevice: device });
      return success({
        sessionId: session._id as string,
        owner: {
          deviceId: owner._id as string,
          name: owner.name,
          signPublicKey: owner.signPublicKey,
        },
      });
    }
    if (decision.kind === "reject") {
      if (decision.wrongCode) await recordWrongCode(ctx, now);
      if (decision.markExpired && session !== null) {
        await ctx.db.patch(session._id, { status: "expired", pendingDevice: undefined });
      }
      return failure(decision.code);
    }
    return failure("PAIRING_CLOSED");
  },
});

const pendingViewValidator = v.object({
  status: pairingStatusValidator,
  expiresAt: v.number(),
  pendingDevice: v.union(pendingDeviceValidator, v.null()),
});

/** Owner-only. The joining device (the owner derives the SAS from it) of one of the workspace's sessions. */
export const getPending = query({
  args: { workspaceId: v.string(), tokenHash: v.string(), sessionId: v.string() },
  returns: resultOf(pendingViewValidator),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireOwner(ctx, args.workspaceId, args.tokenHash);
      const session = await loadOwnSession(ctx, workspace._id, args.sessionId);
      const status = effectiveStatus(session, Date.now());
      return {
        status,
        expiresAt: session.expiresAt,
        pendingDevice: status === "pending" ? (session.pendingDevice ?? null) : null,
      };
    }),
});

/**
 * Owner-only. Approves a `pending` session: stores the sealed key bundle,
 * creates the joining device with `assignedRole`, and schedules the 60s
 * safety-net `purgeSecrets`. `issuedTokenHash` is `SHA-256` of the freshly
 * issued token; the token itself only exists inside the sealed bundle.
 */
export const approve = mutation({
  args: {
    workspaceId: v.string(),
    tokenHash: v.string(),
    sessionId: v.string(),
    assignedRole: roleValidator,
    encryptedWorkspaceKey: v.string(),
    issuedTokenHash: v.string(),
  },
  returns: resultOf(v.object({ deviceId: v.string() })),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireOwner(ctx, args.workspaceId, args.tokenHash);
      const session = await loadOwnSession(ctx, workspace._id, args.sessionId);
      requireSealed(args.encryptedWorkspaceKey, "encryptedWorkspaceKey");
      requireSha256Hex(args.issuedTokenHash, "issuedTokenHash");

      const now = Date.now();
      const status = effectiveStatus(session, now);
      if (status === "expired") throw new MeshFailure("PAIRING_EXPIRED");
      if (status !== "pending" || session.pendingDevice === undefined) {
        throw new MeshFailure("PAIRING_CLOSED", "The pairing session is not awaiting approval.");
      }
      if (await isTokenHashTaken(ctx, args.issuedTokenHash)) {
        throw new MeshFailure("CONFLICT", "This device token is already in use.");
      }

      const deviceId = await ctx.db.insert("devices", {
        workspaceId: workspace._id,
        ...session.pendingDevice,
        role: args.assignedRole,
        tokenHash: args.issuedTokenHash,
        keyVersion: workspace.keyVersion,
        createdAt: now,
      });
      await ctx.db.patch(session._id, {
        status: "approved",
        assignedRole: args.assignedRole,
        encryptedWorkspaceKey: args.encryptedWorkspaceKey,
        issuedTokenHash: args.issuedTokenHash,
      });
      await ctx.scheduler.runAfter(SECRET_RETENTION_MS, internal.pairingSessions.purgeSecrets, {
        sessionId: session._id,
        reason: "unclaimed",
      });
      return { deviceId: deviceId as string };
    }),
});

/** Owner-only. Cancels an open or pending session; terminal and approved sessions are left alone. */
export const cancel = mutation({
  args: { workspaceId: v.string(), tokenHash: v.string(), sessionId: v.string() },
  returns: resultOf(v.null()),
  handler: (ctx, args) =>
    attempt(async () => {
      const { workspace } = await requireOwner(ctx, args.workspaceId, args.tokenHash);
      const session = await loadOwnSession(ctx, workspace._id, args.sessionId);
      if (session.status === "open" || session.status === "pending") {
        await ctx.db.patch(session._id, { status: "cancelled", pendingDevice: undefined });
      }
      return null;
    }),
});

const sessionViewValidator = v.object({
  sessionId: v.string(),
  status: pairingStatusValidator,
  assignedRole: v.optional(roleValidator),
  encryptedWorkspaceKey: v.optional(v.string()),
  workspaceId: v.optional(v.string()),
  deviceId: v.optional(v.string()),
});

interface SessionView {
  sessionId: string;
  status: Doc<"pairingSessions">["status"];
  assignedRole?: Doc<"pairingSessions">["assignedRole"];
  encryptedWorkspaceKey?: string;
  workspaceId?: string;
  deviceId?: string;
}

/**
 * Joining device polls/subscribes with `{ sessionId, codeHash }`. The sealed
 * key and the ids are only revealed once the session is `approved`.
 */
export const getSession = query({
  args: { sessionId: v.string(), codeHash: v.string() },
  returns: resultOf(sessionViewValidator),
  handler: (ctx, args) =>
    attempt<SessionView>(async () => {
      const session = await loadJoinerSession(ctx, args.sessionId, args.codeHash);
      const status = effectiveStatus(session, Date.now());
      if (status !== "approved") return { sessionId: session._id as string, status };

      const device =
        session.issuedTokenHash === undefined
          ? null
          : await ctx.db
              .query("devices")
              .withIndex("by_tokenHash", (q) =>
                q.eq("tokenHash", session.issuedTokenHash as string),
              )
              .first();
      return {
        sessionId: session._id as string,
        status,
        ...(session.assignedRole !== undefined ? { assignedRole: session.assignedRole } : {}),
        ...(session.encryptedWorkspaceKey !== undefined
          ? { encryptedWorkspaceKey: session.encryptedWorkspaceKey }
          : {}),
        workspaceId: session.workspaceId as string,
        ...(device !== null ? { deviceId: device._id as string } : {}),
      };
    }),
});

/**
 * Joining device confirms it stored the key. Idempotent. The sealed secrets
 * are purged 60s later by `purgeSecrets`.
 */
export const ackClaim = mutation({
  args: { sessionId: v.string(), codeHash: v.string() },
  returns: resultOf(v.null()),
  handler: (ctx, args) =>
    attempt(async () => {
      const session = await loadJoinerSession(ctx, args.sessionId, args.codeHash);
      if (session.status !== "approved") {
        throw new MeshFailure("PAIRING_CLOSED", "The pairing session was not approved.");
      }
      if (session.claimedAt !== undefined) return null;
      await ctx.db.patch(session._id, { claimedAt: Date.now() });
      await ctx.scheduler.runAfter(SECRET_RETENTION_MS, internal.pairingSessions.purgeSecrets, {
        sessionId: session._id,
        reason: "claimed",
      });
      return null;
    }),
});

/** Scheduled at `expiresAt`: moves an unapproved session to `expired`. */
export const expireSession = internalMutation({
  args: { sessionId: v.id("pairingSessions") },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (session === null || !shouldExpire(session.status)) return;
    await ctx.db.patch(session._id, { status: "expired", pendingDevice: undefined });
  },
});

/**
 * Drops the sealed `workspaceKey` bundle. `unclaimed` (scheduled at approval)
 * also revokes the orphan device when the joiner never acknowledged;
 * `claimed` (scheduled by `ackClaim`) just purges.
 */
export const purgeSecrets = internalMutation({
  args: {
    sessionId: v.id("pairingSessions"),
    reason: v.union(v.literal("unclaimed"), v.literal("claimed")),
  },
  handler: async (ctx, args) => {
    const session = await ctx.db.get(args.sessionId);
    if (session === null) return;
    const decision = decidePurge(
      {
        status: session.status,
        claimedAt: session.claimedAt,
        hasSecrets: session.encryptedWorkspaceKey !== undefined,
      },
      args.reason,
    );
    if (decision === "skip") return;

    await ctx.db.patch(session._id, {
      encryptedWorkspaceKey: undefined,
      pendingDevice: undefined,
      ...(decision === "purgeAndRevoke" ? { status: "expired" as const } : {}),
    });
    if (decision === "purgeAndRevoke" && session.issuedTokenHash !== undefined) {
      const orphan = await ctx.db
        .query("devices")
        .withIndex("by_tokenHash", (q) => q.eq("tokenHash", session.issuedTokenHash as string))
        .first();
      if (orphan !== null && orphan.revokedAt === undefined) {
        await ctx.db.patch(orphan._id, { revokedAt: Date.now() });
      }
    }
  },
});
