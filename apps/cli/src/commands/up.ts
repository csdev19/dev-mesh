import type { ParsedArgs } from "../args";
import { DEFAULT_DAEMON_TUNING, type CliContext, type DaemonTuning } from "../context";
import { startPresence } from "../daemon/presence";
import { startDataPlane, type DataPlaneHandle } from "../dataPlane/daemon";
import { ActionRunner, type RunnerLogger } from "../runner/actionRunner";
import { InflightStore } from "../runner/inflight";
import { ProposalSync } from "../runner/proposals";
import { ActionsStore, PolicyStore } from "../storage/policy";
import { ConvexControlPlane } from "../transport/convexControlPlane";
import {
  EXIT_FAILURE,
  EXIT_OK,
  credentialStore,
  deviceAuth,
  reportError,
  trustStore,
  usageError,
} from "./common";
import { runtimeOf } from "./expose";

/** Sleeps `ms`, or less when `signal` aborts. Never rejects. */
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

function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** Runs `task` every `periodMs` until `signal` aborts; a failing round is logged, not fatal. */
async function every(
  periodMs: number,
  signal: AbortSignal,
  log: RunnerLogger,
  what: string,
  task: () => Promise<void>,
): Promise<void> {
  while (!signal.aborted) {
    await pause(periodMs, signal);
    if (signal.aborted) return;
    try {
      await task();
    } catch (error) {
      log.warn(`${what}: ${error instanceof Error ? error.message : "failed"}`);
    }
  }
}

/**
 * `dev-mesh up`: the foreground daemon of a runner or owner machine.
 *
 * One process, five jobs: presence keepalive, throttled telemetry, a
 * revocation listener (owner keys are re-checked against the control plane's
 * device list), the examination of remote action edits, and the consumer of
 * this device's `actionRuns` queue. SIGINT/SIGTERM stop it cleanly: the queue
 * subscription closes, running children are killed and reported, presence is
 * disconnected. A second SIGINT exits at once.
 */
/**
 * Printed whenever `trustOwners` is on: an owner signing key that leaks (the
 * web app keeps it in IndexedDB, with no CSP yet) turns into code execution
 * on this machine without any local approval.
 */
export const TRUST_OWNERS_WARNING =
  "WARNING: trustOwners is ON. A stolen owner signing key (the web app keeps it in the browser's IndexedDB) can change what this machine runs, with no local approval. Turn it off with `dev-mesh actions policy --trust-owners off` unless you accept that risk.";

export async function upCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  if (args.positionals.length > 0) return usageError(ctx, "up takes no arguments");
  const store = credentialStore(ctx);
  const loaded = await store.load();
  if (loaded.error) return reportError(ctx, loaded.error);
  if (loaded.data === null) {
    ctx.io.err(
      "error: this machine is not part of a mesh. Run `dev-mesh init` or `dev-mesh join`.",
    );
    return EXIT_FAILURE;
  }
  const credentials = loaded.data;
  if (credentials.role === "guest") {
    ctx.io.err(
      "error: a guest device never runs the daemon (it cannot host actions or report presence). Use the web app.",
    );
    return EXIT_FAILURE;
  }

  const tuning: DaemonTuning = { ...DEFAULT_DAEMON_TUNING, ...ctx.daemonTuning };
  const stamp = () => new Date(ctx.now()).toISOString();
  const log: RunnerLogger = {
    info: (line) => ctx.io.out(`${stamp()} ${line}`),
    warn: (line) => ctx.io.err(`${stamp()} ${line}`),
  };

  const convex = (ctx.connectLive ?? ctx.connect)(credentials.convexUrl);
  const plane = new ConvexControlPlane(convex, {
    selfDeviceId: credentials.deviceId,
    pollIntervalMs: tuning.queuePollMs,
  });
  const policy = new PolicyStore(ctx.home);
  const actions = new ActionsStore(ctx.home, ctx.now);
  const trust = trustStore(ctx);
  const startedAtMs = ctx.now();
  const inflight = await InflightStore.open(ctx.home, startedAtMs);
  const runner = new ActionRunner({
    plane,
    loadCredentials: async () => {
      const current = await store.load();
      if (current.error || current.data === null) throw new Error("credentials are unreadable");
      return current.data;
    },
    policy,
    actions,
    trust,
    inflight,
    nonces: inflight.nonceCache(),
    env: ctx.env,
    log,
    now: ctx.now,
    startedAtMs,
    killGraceMs: tuning.killGraceMs,
  });
  const proposals = new ProposalSync({
    plane,
    actions,
    policy,
    ownerKeys: () => runner.ownerKeys(),
    credentials: async () => {
      const current = await store.load();
      if (current.error || current.data === null) throw new Error("credentials are unreadable");
      return current.data;
    },
    auth: deviceAuth,
    now: ctx.now,
    log,
  });

  // -- shutdown plumbing ---------------------------------------------------
  const stop = new AbortController();
  let exitCode = EXIT_OK;
  const requestStop = (code = EXIT_OK) => {
    if (!stop.signal.aborted) {
      exitCode = code;
      stop.abort();
    }
  };
  const onSignal = () => {
    if (stop.signal.aborted) process.exit(130);
    log.info("stopping (press Ctrl-C again to force)");
    requestStop();
  };
  const external = ctx.shutdown;
  const onExternal = () => requestStop();
  if (external === undefined) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  } else if (external.aborted) {
    requestStop();
  } else {
    external.addEventListener("abort", onExternal, { once: true });
  }

  const loaded0 = await policy.load();
  log.info(
    `dev-mesh up: "${credentials.deviceName}" (${credentials.role}) in workspace ${credentials.workspaceId}`,
  );
  if (loaded0.problem !== undefined)
    log.warn(`policy: ${loaded0.problem} Using the closed default.`);
  if (loaded0.policy.allowedCwdPrefixes.length === 0) {
    log.warn(
      "no allowed working directory: every run will be rejected until you run `dev-mesh actions policy --allow-cwd <dir>`.",
    );
  }
  if (loaded0.policy.trustOwners) log.warn(TRUST_OWNERS_WARNING);
  const local = await actions.load();
  for (const problem of local.problems) log.warn(problem);
  log.info(
    `host policy: trustOwners ${loaded0.policy.trustOwners ? "ON" : "off"}, max ${String(loaded0.policy.maxConcurrentRuns)} concurrent, ${String(local.entries.length)} approved action(s)`,
  );

  const presence = startPresence({
    plane,
    credentials,
    collector: ctx.platform.telemetry(),
    getActiveRuns: () => runner.activeRuns,
    now: ctx.now,
    onError: (scope, error) => log.warn(`presence ${scope}: ${error.message}`),
    ...(tuning.heartbeatIntervalMs !== undefined
      ? { heartbeatIntervalMs: tuning.heartbeatIntervalMs }
      : {}),
    ...(tuning.telemetryBaseTickMs !== undefined
      ? { telemetryBaseTickMs: tuning.telemetryBaseTickMs }
      : {}),
    ...(tuning.firstTelemetryDelayMs !== undefined
      ? { firstTelemetryDelayMs: tuning.firstTelemetryDelayMs }
      : {}),
  });

  let unsubscribe: (() => void) | null = null;
  let dataPlane: DataPlaneHandle | null = null;
  const loops: Promise<void>[] = [];
  try {
    await runner.refreshOwners().catch(() => undefined);
    await runner.recoverOrphans();
    await proposals.run().catch(() => undefined);

    const auth = await deviceAuth(credentials);
    // The data plane never blocks or fails the daemon: it starts only when the
    // host policy enables it, and says why when it cannot.
    dataPlane = await startDataPlane({
      plane,
      auth,
      credentials,
      policy,
      ownerKeys: () => runner.ownerKeys(),
      nonces: inflight.nonceCache({ ttlMs: 5 * 60_000 }),
      runtime: runtimeOf(ctx),
      env: ctx.env,
      log,
      now: ctx.now,
    }).catch((error: unknown) => {
      log.warn(`data plane: ${error instanceof Error ? error.message : "failed to start"}`);
      return null;
    });
    if (dataPlane !== null) {
      log.info(`data plane: tmux attach over ${dataPlane.transport}`);
    } else {
      log.info("data plane: off (enable it in ~/.dev-mesh/policy.json, see `dataPlane`)");
    }
    unsubscribe = plane.subscribeQueuedRunRows(
      auth,
      { targetDeviceId: credentials.deviceId },
      {
        onRows: (rows) => {
          if (stop.signal.aborted) return;
          runner.handleQueued(rows).catch((error: unknown) => {
            log.warn(`queue: ${error instanceof Error ? error.message : "failed"}`);
          });
        },
        onError: (error) => {
          if (error.code === "DEVICE_REVOKED" || error.code === "UNAUTHORIZED") {
            log.warn(`this device can no longer use the control plane (${error.code}); stopping.`);
            requestStop(EXIT_FAILURE);
          } else {
            log.warn(`queue: ${error.message}`);
          }
        },
      },
    );
    log.info("listening for signed runs. Ctrl-C to stop.");

    loops.push(
      every(tuning.deviceRefreshMs, stop.signal, log, "revocation check", () =>
        runner.refreshOwners(),
      ),
      every(tuning.actionSyncMs, stop.signal, log, "action sync", () => proposals.run()),
      every(tuning.flushMs, stop.signal, log, "report retry", () => runner.flushPending()),
    );
    await untilAborted(stop.signal);
  } finally {
    unsubscribe?.();
    requestStop();
    await Promise.allSettled(loops);
    await dataPlane?.stop().catch(() => undefined);
    await runner.shutdown();
    await presence.stop();
    await convex.close?.().catch(() => undefined);
    external?.removeEventListener("abort", onExternal);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  log.info("stopped.");
  return exitCode;
}
