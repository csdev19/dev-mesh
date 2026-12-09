import { revokeDevice, rotateWorkspaceKey } from "@dev-mesh/application";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import {
  EXIT_OK,
  credentialStore,
  hasFlag,
  openSession,
  reportError,
  trustStore,
  usageError,
} from "./common";

/** `dev-mesh revoke <deviceId> [--rotate]`: owner-only; `--rotate` also rotates the workspace key. */
export async function revokeCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const deviceId = args.positionals[0];
  if (deviceId === undefined)
    return usageError(ctx, "usage: dev-mesh revoke <deviceId> [--rotate]");

  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;

  const revoked = await revokeDevice({ workspaces: plane }, { credentials, deviceId });
  if (revoked.error) return reportError(ctx, revoked.error);
  ctx.io.out(`Device ${deviceId} revoked: its token is rejected from now on.`);

  if (!hasFlag(args, "rotate")) {
    ctx.io.out(
      "It may still hold the old workspace key. Run `dev-mesh rotate-key` to cut it off from new data.",
    );
    return EXIT_OK;
  }
  const rotated = await rotateWorkspaceKey(
    { workspaces: plane, credentials: credentialStore(ctx), trust: trustStore(ctx) },
    { credentials },
  );
  if (rotated.error) {
    ctx.io.err(
      `Device ${deviceId} stays revoked, but the workspace key was NOT rotated; it still holds the old key.`,
    );
    return reportError(ctx, rotated.error);
  }
  ctx.io.out(`Workspace key rotated to version ${String(rotated.data.keyVersion)}.`);
  return EXIT_OK;
}
