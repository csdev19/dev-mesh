import { rotateWorkspaceKey } from "@dev-mesh/application";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { EXIT_OK, credentialStore, openSession, reportError, trustStore } from "./common";

/**
 * `dev-mesh rotate-key`: owner-only. Generates a new workspace key, seals it to
 * every other active device (each must be pinned from a verified pairing), and stores it locally. Other devices pick it up with
 * `dev-mesh sync-key`.
 */
export async function rotateKeyCommand(_args: ParsedArgs, ctx: CliContext): Promise<number> {
  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;

  const rotated = await rotateWorkspaceKey(
    { workspaces: plane, credentials: credentialStore(ctx), trust: trustStore(ctx) },
    { credentials },
  );
  if (rotated.error) return reportError(ctx, rotated.error);

  const others = rotated.data.deviceIds.length;
  ctx.io.out(`Workspace key rotated to version ${String(rotated.data.keyVersion)}.`);
  ctx.io.out(
    `Sealed to ${String(others)} other active device(s); each runs \`dev-mesh sync-key\` to pick it up.`,
  );
  return EXIT_OK;
}
