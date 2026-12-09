import {
  reportTelemetry,
  shouldSendTelemetry,
  type AppError,
  type LastSentTelemetry,
} from "@dev-mesh/application";
import { hashToken } from "@dev-mesh/crypto";
import type { DeviceAuth, ITelemetryPort, MeshResult } from "@dev-mesh/domain/repositories";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";
import type { TelemetryCollector } from "../platform/telemetry";

/** What presence needs from the control plane (`ConvexControlPlane` implements it). */
export interface PresencePort extends ITelemetryPort {
  heartbeat(
    auth: DeviceAuth,
    sessionId: string,
    intervalMs: number,
  ): MeshResult<{ sessionToken: string }>;
  disconnectPresence(auth: DeviceAuth, sessionToken: string): MeshResult<void>;
}

export type PresenceScope = "heartbeat" | "telemetry" | "disconnect";

export interface StartPresenceOptions {
  readonly plane: PresencePort;
  readonly credentials: LocalCredentials;
  readonly collector: TelemetryCollector;
  /** Runs in flight on this device; the throttle treats a change as worth a write. */
  readonly getActiveRuns?: () => number;
  /** Failures are non-fatal and retried; this only reports them. */
  readonly onError?: (scope: PresenceScope, error: AppError | Error) => void;
  /** Keepalive period. The device counts as offline 2.5x this after the last beat. Default 10 s. */
  readonly heartbeatIntervalMs?: number;
  /** Idle backoff starts here and resets after every write. Default 30 s. */
  readonly telemetryBaseTickMs?: number;
  /** Idle backoff never exceeds this, so the 120 s keepalive write always lands. Default 60 s. */
  readonly telemetryMaxTickMs?: number;
  /** Wait before the first telemetry sample, so the CPU delta covers real time. Default 2 s. */
  readonly firstTelemetryDelayMs?: number;
  /** Stable per process; `[A-Za-z0-9_-]{1,64}`. Defaults to a random id. */
  readonly sessionId?: string;
  readonly now?: () => number;
}

export interface PresenceHandle {
  readonly sessionId: string;
  /** Stops both loops and tells the control plane this session is gone (best effort). */
  stop(): Promise<void>;
}

const HEARTBEAT_MAX_BACKOFF_MS = 60_000;
/** The device is gone for good: retrying only hammers the control plane. */
const FATAL_CODES: ReadonlySet<string> = new Set(["DEVICE_REVOKED", "UNAUTHORIZED"]);

async function authOf(credentials: LocalCredentials): Promise<DeviceAuth> {
  return {
    workspaceId: credentials.workspaceId,
    tokenHash: await hashToken(credentials.deviceToken),
  };
}

/**
 * Keeps this device online and its telemetry fresh. Stage 3's `dev-mesh up`
 * calls this once; there is no other trigger, and `dev-mesh clip` never does.
 *
 * - Heartbeat: `presence.heartbeat` every `heartbeatIntervalMs`. `@convex-dev/presence`
 *   marks the device offline by itself when beats stop (crash, lost network),
 *   so there is no `lastSeen` write.
 * - Telemetry (owner and runner only): sample every tick, write only when
 *   `shouldSendTelemetry` allows; an idle machine backs off from 30 s to 60 s.
 */
export function startPresence(options: StartPresenceOptions): PresenceHandle {
  const { plane, credentials, collector } = options;
  const now = options.now ?? Date.now;
  const heartbeatMs = options.heartbeatIntervalMs ?? 10_000;
  const baseTickMs = options.telemetryBaseTickMs ?? 30_000;
  const maxTickMs = options.telemetryMaxTickMs ?? 60_000;
  const sessionId = options.sessionId ?? `cli-${crypto.randomUUID()}`;
  const report = options.onError ?? (() => undefined);

  // Hashed once: the token never changes while this process runs.
  const auth = authOf(credentials);
  let stopped = false;
  let sessionToken: string | null = null;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const inFlight = new Set<Promise<void>>();

  const schedule = (task: () => Promise<void>, delayMs: number) => {
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      const running = task().finally(() => inFlight.delete(running));
      inFlight.add(running);
    }, delayMs);
    timers.add(timer);
  };

  const fail = (scope: PresenceScope, error: AppError | Error): boolean => {
    report(scope, error);
    if ("code" in error && FATAL_CODES.has(error.code)) {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      return true;
    }
    return false;
  };

  let failures = 0;
  const heartbeatLoop = async (): Promise<void> => {
    if (stopped) return;
    let delay = heartbeatMs;
    try {
      const result = await plane.heartbeat(await auth, sessionId, heartbeatMs);
      if (result.error) {
        if (fail("heartbeat", result.error)) return;
        failures += 1;
      } else {
        failures = 0;
        sessionToken = result.data.sessionToken;
      }
    } catch (error) {
      failures += 1;
      if (fail("heartbeat", error instanceof Error ? error : new Error(String(error)))) return;
    }
    if (failures > 0) delay = Math.min(heartbeatMs * 2 ** failures, HEARTBEAT_MAX_BACKOFF_MS);
    schedule(heartbeatLoop, delay);
  };

  let last: LastSentTelemetry | null = null;
  let tickMs = baseTickMs;
  const telemetryLoop = async (): Promise<void> => {
    if (stopped) return;
    try {
      const snapshot = await collector.collect(options.getActiveRuns?.() ?? 0);
      const at = now();
      if (shouldSendTelemetry(last, snapshot, at)) {
        const sent = await reportTelemetry({ telemetry: plane }, { credentials, snapshot });
        if (sent.error) {
          if (fail("telemetry", sent.error)) return;
        } else {
          last = {
            cpuPct: snapshot.cpuPct,
            memPct: snapshot.memPct,
            activeRuns: snapshot.activeRuns,
            sentAt: at,
          };
          tickMs = baseTickMs;
        }
      } else {
        tickMs = Math.min(Math.ceil(tickMs * 1.5), maxTickMs);
      }
    } catch (error) {
      if (fail("telemetry", error instanceof Error ? error : new Error(String(error)))) return;
    }
    schedule(telemetryLoop, tickMs);
  };

  schedule(heartbeatLoop, 0);
  // A guest never reports load; the control plane would reject it anyway.
  if (credentials.role !== "guest") {
    schedule(telemetryLoop, options.firstTelemetryDelayMs ?? 2_000);
  }

  return {
    sessionId,
    async stop() {
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.allSettled(inFlight);
      if (sessionToken === null) return;
      const token = sessionToken;
      sessionToken = null;
      try {
        const result = await plane.disconnectPresence(await auth, token);
        if (result.error) report("disconnect", result.error);
      } catch (error) {
        report("disconnect", error instanceof Error ? error : new Error(String(error)));
      }
    },
  };
}
