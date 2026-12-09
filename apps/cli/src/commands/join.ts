import { claimApproval, parseInvite, submitJoin } from "@dev-mesh/application";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { resolveConvexUrl } from "../transport/convexClient";
import {
  EXIT_OK,
  controlPlane,
  credentialStore,
  deviceProfile,
  hasFlag,
  reportError,
  stringFlag,
  trustStore,
  usageError,
} from "./common";

/**
 * `dev-mesh join <code|devmesh://...> [--convex <url>] [--name <label>] [--force]`
 *
 * Registers a join request, shows the 4-digit SAS for the owner to compare,
 * then waits for approval and stores the unsealed credentials.
 */
export async function joinCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const input = args.positionals[0];
  if (input === undefined) return usageError(ctx, "usage: dev-mesh join <code> [--convex <url>]");

  const invite = parseInvite(input);
  if (invite.error) return reportError(ctx, invite.error);

  // An explicit --convex wins over the URL embedded in an invite link.
  const url = resolveConvexUrl({
    flag: stringFlag(args, "convex") ?? invite.data.convexUrl,
    env: ctx.env,
  });
  if (url.error !== null) return usageError(ctx, url.error);

  const store = credentialStore(ctx);
  const existing = await store.load();
  if (existing.error) return reportError(ctx, existing.error);
  if (existing.data !== null && !hasFlag(args, "force")) {
    return usageError(
      ctx,
      "this machine already belongs to a mesh; pass --force to replace its credentials",
    );
  }

  const plane = controlPlane(ctx, url.data);
  const join = await submitJoin(
    { pairing: plane },
    { codeOrUri: invite.data.code, convexUrl: url.data, device: deviceProfile(ctx, args) },
  );
  if (join.error) return reportError(ctx, join.error);

  ctx.io.out(`Verification digits: ${join.data.sas}`);
  ctx.io.out(
    `Check that the owner "${join.data.owner.name}" sees the same digits, then wait for approval...`,
  );

  const claimed = await claimApproval(
    {
      workspaces: plane,
      pairing: plane,
      credentials: store,
      trust: trustStore(ctx),
      sleep: ctx.sleep,
    },
    { join: join.data, intervalMs: ctx.pollIntervalMs },
  );
  if (claimed.error) return reportError(ctx, claimed.error);

  ctx.io.out(`Joined as ${claimed.data.role} "${claimed.data.deviceName}".`);
  ctx.io.out(`  workspace  ${claimed.data.workspaceId}`);
  ctx.io.out(`  device     ${claimed.data.deviceId}`);
  ctx.io.out(`  secrets    ${store.path} (mode 600)`);
  return EXIT_OK;
}
