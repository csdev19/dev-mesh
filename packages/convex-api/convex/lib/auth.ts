import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { MeshFailure } from "./errors";
import { isSha256Hex } from "./validation";

/**
 * Device authentication. Clients send `SHA-256(deviceToken)` (`tokenHash`);
 * the plaintext token never reaches Convex. Every failure that is not a
 * revocation is the same `UNAUTHORIZED` so nothing about which workspaces or
 * hashes exist can be probed.
 */

type AuthCtx = Pick<QueryCtx, "db">;

export interface AuthedDevice {
  device: Doc<"devices">;
  workspace: Doc<"workspaces">;
}

function unauthorized(): MeshFailure {
  return new MeshFailure("UNAUTHORIZED");
}

/** Resolves an active (non-revoked) device of `workspaceId` from its token hash. */
export async function requireDevice(
  ctx: AuthCtx,
  workspaceId: string,
  tokenHash: string,
): Promise<AuthedDevice> {
  if (!isSha256Hex(tokenHash)) throw unauthorized();
  const normalizedWorkspaceId = ctx.db.normalizeId("workspaces", workspaceId);
  if (normalizedWorkspaceId === null) throw unauthorized();

  const matches = await ctx.db
    .query("devices")
    .withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash))
    .take(2);
  // Token hashes are unique by construction; refuse anything ambiguous.
  const device = matches.length === 1 ? matches[0] : undefined;
  if (device === undefined || device.workspaceId !== normalizedWorkspaceId) throw unauthorized();

  if (device.revokedAt !== undefined) throw new MeshFailure("DEVICE_REVOKED");

  const workspace = await ctx.db.get(normalizedWorkspaceId);
  if (workspace === null) throw unauthorized();
  return { device, workspace };
}

/** Like {@link requireDevice}, additionally requiring the `owner` role. */
export async function requireOwner(
  ctx: AuthCtx,
  workspaceId: string,
  tokenHash: string,
): Promise<AuthedDevice> {
  const authed = await requireDevice(ctx, workspaceId, tokenHash);
  if (authed.device.role !== "owner") throw unauthorized();
  return authed;
}

/** True when `tokenHash` is already assigned to any device (revoked or not). */
export async function isTokenHashTaken(ctx: AuthCtx, tokenHash: string): Promise<boolean> {
  const existing = await ctx.db
    .query("devices")
    .withIndex("by_tokenHash", (q) => q.eq("tokenHash", tokenHash))
    .first();
  return existing !== null;
}
