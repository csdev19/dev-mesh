import { initWorkspace } from "@dev-mesh/application";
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
  usageError,
} from "./common";

/** `dev-mesh init [--convex <url>] [--name <label>] [--workspace <name>] [--force]` */
export async function initCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const url = resolveConvexUrl({ flag: stringFlag(args, "convex"), env: ctx.env });
  if (url.error !== null) return usageError(ctx, url.error);

  const store = credentialStore(ctx);
  const plane = controlPlane(ctx, url.data);
  const result = await initWorkspace(
    { workspaces: plane, credentials: store },
    {
      convexUrl: url.data,
      workspaceName: stringFlag(args, "workspace") ?? "Personal Mesh",
      device: deviceProfile(ctx, args),
      overwrite: hasFlag(args, "force"),
    },
  );
  if (result.error) return reportError(ctx, result.error);

  ctx.io.out(`Workspace created. This device "${result.data.deviceName}" is the owner.`);
  ctx.io.out(`  workspace  ${result.data.workspaceId}`);
  ctx.io.out(`  device     ${result.data.deviceId}`);
  ctx.io.out(`  control    ${url.data}`);
  ctx.io.out(`  secrets    ${store.path} (mode 600)`);
  ctx.io.out("Next: `dev-mesh pair` on this device, then `dev-mesh join <code>` on the other.");
  return EXIT_OK;
}
