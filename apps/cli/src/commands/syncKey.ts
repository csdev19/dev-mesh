import { openSealedWorkspaceKey } from "@dev-mesh/application";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import {
  EXIT_OK,
  credentialStore,
  deviceAuth,
  openSession,
  reportError,
  trustStore,
} from "./common";

/**
 * `dev-mesh sync-key`: picks up a rotated workspace key that the owner sealed
 * to this device, stores it, and acknowledges the new key version.
 */
export async function syncKeyCommand(_args: ParsedArgs, ctx: CliContext): Promise<number> {
  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;
  const auth = await deviceAuth(credentials);

  const pending = await plane.getPendingWorkspaceKey(auth);
  if (pending.error) return reportError(ctx, pending.error);
  if (pending.data === null) {
    ctx.io.out(`Already up to date (key version ${String(credentials.keyVersion)}).`);
    return EXIT_OK;
  }

  const key = await openSealedWorkspaceKey({
    credentials,
    trust: trustStore(ctx),
    encryptedWorkspaceKey: pending.data.encryptedWorkspaceKey,
    keyVersion: pending.data.keyVersion,
  });
  if (key.error) return reportError(ctx, key.error);

  const saved = await credentialStore(ctx).save({
    ...credentials,
    workspaceKey: key.data,
    keyVersion: pending.data.keyVersion,
  });
  if (saved.error) return reportError(ctx, saved.error);

  const acknowledged = await plane.acknowledgeKeyVersion(auth, pending.data.keyVersion);
  if (acknowledged.error) return reportError(ctx, acknowledged.error);

  ctx.io.out(`Workspace key updated to version ${String(pending.data.keyVersion)}.`);
  return EXIT_OK;
}
