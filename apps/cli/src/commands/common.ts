import type { AppError } from "@dev-mesh/application";
import { hashToken } from "@dev-mesh/crypto";
import type { DeviceAuth } from "@dev-mesh/domain/repositories";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";
import { hasFlag, stringFlag, type ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { FileCredentialStore } from "../storage/credentials";
import { TrustCacheStore } from "../storage/trustCache";
import { ConvexControlPlane } from "../transport/convexControlPlane";

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

/** Prints a use-case or adapter error. Never includes secrets: errors carry codes and messages only. */
export function reportError(ctx: CliContext, error: AppError): number {
  ctx.io.err(`error [${error.code}]: ${error.message}`);
  if (error.code === "DEVICE_REVOKED") {
    ctx.io.err("This device was revoked. Run `dev-mesh join <code>` to pair again.");
  }
  return EXIT_FAILURE;
}

export function usageError(ctx: CliContext, message: string): number {
  ctx.io.err(`error: ${message}`);
  return EXIT_USAGE;
}

export function credentialStore(ctx: CliContext): FileCredentialStore {
  return new FileCredentialStore(ctx.home);
}

export function trustStore(ctx: CliContext): TrustCacheStore {
  return new TrustCacheStore(ctx.home, ctx.now);
}

export function controlPlane(
  ctx: CliContext,
  convexUrl: string,
  selfDeviceId?: string,
): ConvexControlPlane {
  return new ConvexControlPlane(ctx.connect(convexUrl), { selfDeviceId });
}

export type Session = {
  readonly credentials: LocalCredentials;
  readonly plane: ConvexControlPlane;
};

/** Loads this machine's credentials, or explains how to create them. */
export async function openSession(ctx: CliContext): Promise<Session | number> {
  const loaded = await credentialStore(ctx).load();
  if (loaded.error) return reportError(ctx, loaded.error);
  if (loaded.data === null) {
    ctx.io.err(
      "error: this machine is not part of a mesh. Run `dev-mesh init` or `dev-mesh join`.",
    );
    return EXIT_FAILURE;
  }
  return {
    credentials: loaded.data,
    plane: controlPlane(ctx, loaded.data.convexUrl, loaded.data.deviceId),
  };
}

export async function deviceAuth(credentials: LocalCredentials): Promise<DeviceAuth> {
  return {
    workspaceId: credentials.workspaceId,
    tokenHash: await hashToken(credentials.deviceToken),
  };
}

/** Device profile for this machine, with the optional `--name` label applied. */
export function deviceProfile(ctx: CliContext, args: ParsedArgs) {
  const host = ctx.hostProfile();
  return { ...host, name: stringFlag(args, "name") ?? host.name };
}

export { hasFlag, stringFlag };

/**
 * Output of a remote process is untrusted text. Control characters, and with
 * them terminal escape sequences, are replaced before it reaches a terminal.
 */
export function sanitizeForTerminal(text: string): string {
  return (
    text
      .replaceAll("\r\n", "\n")
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "?")
  );
}
