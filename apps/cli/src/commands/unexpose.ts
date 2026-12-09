import { hasFlag, type ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { ExposeStore, isProcessAlive } from "../dataPlane/exposeState";
import { EXIT_FAILURE, EXIT_OK, deviceAuth, openSession, usageError } from "./common";
import { runtimeOf, tailscaleOf, teardownExposure } from "./expose";

/**
 * `dev-mesh unexpose <port> | --all`: stops publishing a previously exposed
 * port: removes the Tailscale mount, deactivates the Convex preview and drops
 * the local record. A running `dev-mesh expose` notices and exits. Safe to run
 * for a crashed `expose` whose mount was left behind.
 */
export async function unexposeCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const all = hasFlag(args, "all");
  if (all === args.positionals.length > 0 || args.positionals.length > 1) {
    return usageError(ctx, "unexpose takes one port, or --all");
  }
  const store = new ExposeStore(ctx.home);
  let targets = await store.all();
  if (!all) {
    const raw = args.positionals[0] as string;
    const port = /^\d{1,5}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return usageError(ctx, "unexpose takes a port between 1 and 65535");
    }
    targets = targets.filter((e) => e.port === port);
    if (targets.length === 0) {
      ctx.io.err(`error: port ${String(port)} is not exposed from this machine.`);
      return EXIT_FAILURE;
    }
  } else if (targets.length === 0) {
    ctx.io.out("Nothing is exposed.");
    return EXIT_OK;
  }

  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const auth = await deviceAuth(session.credentials);
  const tailscale = tailscaleOf(runtimeOf(ctx));
  let failed = false;
  for (const exposure of targets) {
    // Removing the record first tells a running `expose` to stop refreshing the preview.
    await store.remove(exposure.port);
    const ok = await teardownExposure(exposure, { plane: session.plane, auth, tailscale, store });
    const holder =
      exposure.pid !== process.pid && isProcessAlive(exposure.pid, exposure.pidStamp)
        ? ` (process ${String(exposure.pid)} will exit)`
        : "";
    if (ok) {
      ctx.io.out(`Unexposed port ${String(exposure.port)}${holder}.`);
    } else {
      failed = true;
      ctx.io.err(
        `error: could not remove the Tailscale mount of port ${String(exposure.port)}; check \`tailscale serve status\`.`,
      );
    }
  }
  return failed ? EXIT_FAILURE : EXIT_OK;
}
