import { hasUnsafeTextChars } from "@dev-mesh/domain/schemas";
import { hasFlag, stringFlag, type ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { BRIDGE_SERVE_PATH } from "../dataPlane/policy";
import { ExposeStore, isProcessAlive, processStamp, type Exposure } from "../dataPlane/exposeState";
import { defaultDataPlaneRuntime, type DataPlaneRuntime } from "../dataPlane/runtime";
import {
  SERVE_HTTPS_PORTS,
  TailscaleServe,
  mountUrl,
  validateMountPath,
  type ServeMount,
} from "../dataPlane/tailscaleServe";
import { sanitizeInline } from "../sanitize";
import { EXIT_FAILURE, EXIT_OK, deviceAuth, openSession, reportError, usageError } from "./common";

export const TAILNET_WARNING =
  "Anyone on your tailnet who has this URL can reach this app. Tailscale Serve is tailnet-only (this command never makes anything public), but the app itself decides who may do what.";

export function runtimeOf(ctx: CliContext): DataPlaneRuntime {
  const base = defaultDataPlaneRuntime();
  return {
    ...base,
    ...ctx.dataPlane,
    tuning: { ...base.tuning, ...ctx.dataPlane?.tuning },
  };
}

export function tailscaleOf(runtime: DataPlaneRuntime): TailscaleServe {
  return new TailscaleServe({
    run: runtime.run,
    ...(runtime.tailscaleBinary !== undefined ? { binary: runtime.tailscaleBinary } : {}),
  });
}

/** Sleeps `ms`, or less when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** An `AbortSignal` that fires on SIGINT/SIGTERM, or on `ctx.shutdown` in tests. */
function stopSignal(ctx: CliContext): { signal: AbortSignal; dispose(): void } {
  const stop = new AbortController();
  const request = () => stop.abort();
  const external = ctx.shutdown;
  if (external === undefined) {
    process.on("SIGINT", request);
    process.on("SIGTERM", request);
  } else if (external.aborted) {
    request();
  } else {
    external.addEventListener("abort", request, { once: true });
  }
  return {
    signal: stop.signal,
    dispose: () => {
      external?.removeEventListener("abort", request);
      process.off("SIGINT", request);
      process.off("SIGTERM", request);
    },
  };
}

function validText(value: string): boolean {
  return value.length >= 1 && value.length <= 64 && !hasUnsafeTextChars(value);
}

/** Picks the first HTTPS port whose root nobody else holds. */
function freeRootPort(taken: readonly Exposure[]): number | undefined {
  const used = new Set(taken.filter((e) => e.path === "/").map((e) => e.httpsPort));
  return SERVE_HTTPS_PORTS.find((port) => !used.has(port));
}

/**
 * `dev-mesh expose <port> [--label x] [--tag project] [--path /p] [--allow-privileged]`
 *
 * Publishes a LOOPBACK port at an https:// URL on this node's MagicDNS name via
 * `tailscale serve` (tailnet only), then registers the URL in Convex so the
 * web app can open it. It stays in the foreground, refreshing the Convex row,
 * and removes everything on Ctrl-C, SIGTERM or `dev-mesh unexpose`.
 *
 * Each preview takes its own HTTPS port (443, 8443, 10000) and sits at the URL
 * root, which is what dev servers with absolute asset paths and HMR need.
 * `--path` mounts it under a path of port 443 instead (the app must cope with that).
 */
export async function exposeCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  if (args.positionals.length !== 1) return usageError(ctx, "expose takes one local port");
  const rawPort = args.positionals[0] as string;
  const port = /^\d{1,5}$/.test(rawPort) ? Number(rawPort) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return usageError(ctx, `"${sanitizeInline(rawPort)}" is not a port between 1 and 65535`);
  }
  if (port < 1024 && !hasFlag(args, "allow-privileged")) {
    return usageError(
      ctx,
      `port ${String(port)} is a privileged port; pass --allow-privileged if you really mean to expose it`,
    );
  }
  const label = stringFlag(args, "label") ?? `port ${String(port)}`;
  const tag = stringFlag(args, "tag");
  if (!validText(label)) return usageError(ctx, "--label must be 1-64 printable characters");
  if (tag !== undefined && !validText(tag)) {
    return usageError(ctx, "--tag must be 1-64 printable characters");
  }
  const customPath = stringFlag(args, "path");
  if (customPath !== undefined) {
    const problem = validateMountPath(customPath);
    if (problem !== null) return usageError(ctx, `--path: ${problem}`);
    if (customPath === "/" || customPath.startsWith(BRIDGE_SERVE_PATH)) {
      return usageError(ctx, `--path must not be / or start with ${BRIDGE_SERVE_PATH}`);
    }
  }

  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;
  if (credentials.role === "guest") {
    ctx.io.err("error: a guest device cannot publish previews. Use a runner or owner device.");
    return EXIT_FAILURE;
  }
  const runtime = runtimeOf(ctx);
  const tailscale = tailscaleOf(runtime);

  // Certificates first: nothing is served or registered unless an https:// URL will work.
  const probe = await tailscale.probe();
  if (!probe.ok) {
    ctx.io.err(`error: ${probe.message}`);
    return EXIT_FAILURE;
  }
  const host = await runtime.probePort(port);
  if (host === null) {
    ctx.io.err(
      `error: nothing is listening on 127.0.0.1:${String(port)} (or ::1). Start your app first; only loopback ports can be exposed.`,
    );
    return EXIT_FAILURE;
  }

  const store = new ExposeStore(ctx.home);
  const others = (await store.all()).filter((e) => e.port !== port);
  const mine = await store.get(port);
  if (mine !== undefined && mine.pid !== process.pid && isProcessAlive(mine.pid, mine.pidStamp)) {
    ctx.io.err(
      `error: port ${String(port)} is already exposed by process ${String(mine.pid)}. Run \`dev-mesh unexpose ${String(port)}\` first.`,
    );
    return EXIT_FAILURE;
  }
  const live = others.filter((e) => isProcessAlive(e.pid, e.pidStamp));
  let mount: ServeMount;
  if (customPath !== undefined) {
    mount = { httpsPort: 443, path: customPath };
    if (live.some((e) => e.httpsPort === 443 && e.path === customPath)) {
      ctx.io.err(`error: ${customPath} is already used by another exposed port.`);
      return EXIT_FAILURE;
    }
  } else {
    const free = freeRootPort(live);
    if (free === undefined) {
      ctx.io.err(
        `error: the HTTPS ports ${SERVE_HTTPS_PORTS.join(", ")} are all in use. Unexpose one, or pass --path /name.`,
      );
      return EXIT_FAILURE;
    }
    mount = { httpsPort: free, path: "/" };
  }
  const url = mountUrl(probe.dnsName, mount);

  // Handlers recorded in exposed.json for this very mount are ours (a crashed `expose` leaves one
  // behind); anything else on the mount belongs to someone else and `serve` refuses to replace it.
  const ownedTargets = (await store.all())
    .filter((e) => e.httpsPort === mount.httpsPort && e.path === mount.path)
    .map((e) => `http://${e.host === "::1" ? "[::1]" : e.host}:${String(e.port)}`);
  const served = await tailscale.serve(mount, { host, port }, { ownedTargets });
  if (!served.ok) {
    ctx.io.err(`error: ${served.message}`);
    return EXIT_FAILURE;
  }
  const auth = await deviceAuth(credentials);
  const pointer = {
    localPort: port,
    label,
    ...(tag !== undefined ? { projectTag: tag } : {}),
    transport: "tailscale_serve" as const,
    httpsUrl: url,
  };
  const registered = await plane.upsertPreview(auth, pointer);
  if (registered.error) {
    await tailscale.unserve(mount);
    return reportError(ctx, registered.error);
  }
  const exposure: Exposure = {
    port,
    host,
    httpsPort: mount.httpsPort,
    path: mount.path,
    label,
    ...(tag !== undefined ? { projectTag: tag } : {}),
    url,
    pid: process.pid,
    ...(processStamp(process.pid) !== null
      ? { pidStamp: processStamp(process.pid) as string }
      : {}),
    startedAt: ctx.now(),
  };
  await store.put(exposure);

  ctx.io.out(`Exposed ${host === "::1" ? "[::1]" : host}:${String(port)} at ${url}`);
  ctx.io.out(TAILNET_WARNING);
  ctx.io.out(`Ctrl-C or \`dev-mesh unexpose ${String(port)}\` stops it.`);

  const stop = stopSignal(ctx);
  try {
    let sinceRefresh = 0;
    while (!stop.signal.aborted) {
      await pause(runtime.tuning.exposeWatchMs, stop.signal);
      if (stop.signal.aborted) break;
      const current = await store.get(port);
      // `unexpose` removed the entry (or another process took the port over): finish.
      if (current === undefined || current.pid !== process.pid) break;
      sinceRefresh += runtime.tuning.exposeWatchMs;
      if (sinceRefresh >= runtime.tuning.exposeRefreshMs) {
        sinceRefresh = 0;
        const refreshed = await plane.upsertPreview(auth, pointer).catch(() => null);
        if (
          refreshed?.error?.code === "DEVICE_REVOKED" ||
          refreshed?.error?.code === "UNAUTHORIZED"
        ) {
          ctx.io.err(`error: this device can no longer publish (${refreshed.error.code}).`);
          break;
        }
      }
    }
  } finally {
    stop.dispose();
    await teardownExposure(exposure, { plane, auth, tailscale, store });
    ctx.io.out(`Stopped exposing port ${String(port)}.`);
  }
  return EXIT_OK;
}

/** Removes the Tailscale mount and the Convex pointer. Every step is idempotent and best effort. */
export async function teardownExposure(
  exposure: Exposure,
  deps: {
    readonly plane: {
      deactivatePreview(
        auth: Awaited<ReturnType<typeof deviceAuth>>,
        port: number,
      ): Promise<unknown>;
    };
    readonly auth: Awaited<ReturnType<typeof deviceAuth>>;
    readonly tailscale: TailscaleServe;
    readonly store: ExposeStore;
  },
): Promise<boolean> {
  const unserved = await deps.tailscale
    .unserve({ httpsPort: exposure.httpsPort, path: exposure.path })
    .catch(() => ({ ok: false as const, message: "failed" }));
  await Promise.resolve(deps.plane.deactivatePreview(deps.auth, exposure.port)).catch(
    () => undefined,
  );
  const current = await deps.store.get(exposure.port);
  if (current !== undefined && current.pid === exposure.pid) await deps.store.remove(exposure.port);
  return unserved.ok;
}
