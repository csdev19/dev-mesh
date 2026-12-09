import type { ITelemetryPort } from "@dev-mesh/domain/repositories";
import {
  TelemetrySnapshotSchema,
  type LocalCredentials,
  type TelemetrySnapshot,
} from "@dev-mesh/domain/schemas";
import { authOf, fail, invalid, ok, type AppResult } from "./shared";

/** No telemetry write sooner than this after the previous one. */
export const TELEMETRY_MIN_INTERVAL_MS = 25_000;
/** A heartbeat write is due after this long, even if nothing changed. */
export const TELEMETRY_MAX_INTERVAL_MS = 120_000;
/** CPU or memory must move by at least this many points to justify a write. */
export const TELEMETRY_DELTA_PCT = 5;

/** The fields the throttle compares. */
export interface TelemetrySample {
  readonly cpuPct: number;
  readonly memPct: number;
  readonly activeRuns: number;
}

export interface LastSentTelemetry extends TelemetrySample {
  /** Epoch ms of the write. */
  readonly sentAt: number;
}

/**
 * Pure: should this sample reach Convex? Yes when nothing was sent yet; when
 * at least 25 s passed and CPU or memory moved by 5 points or more, or the
 * active-run count changed; or when 120 s passed regardless. A clock that went
 * backwards counts as stale and sends, so the stored snapshot recovers.
 */
export function shouldSendTelemetry(
  last: LastSentTelemetry | null,
  next: TelemetrySample,
  nowMs: number,
): boolean {
  if (last === null) return true;
  const elapsedMs = nowMs - last.sentAt;
  if (elapsedMs < 0 || elapsedMs >= TELEMETRY_MAX_INTERVAL_MS) return true;
  if (elapsedMs < TELEMETRY_MIN_INTERVAL_MS) return false;
  return (
    Math.abs(next.cpuPct - last.cpuPct) >= TELEMETRY_DELTA_PCT ||
    Math.abs(next.memPct - last.memPct) >= TELEMETRY_DELTA_PCT ||
    next.activeRuns !== last.activeRuns
  );
}

export interface ReportTelemetryDeps {
  readonly telemetry: ITelemetryPort;
}

export interface ReportTelemetryInput {
  /** Owner or runner; the control plane rejects `guest`. */
  readonly credentials: LocalCredentials;
  readonly snapshot: TelemetrySnapshot;
}

/** Validates and writes one snapshot. Callers gate it with {@link shouldSendTelemetry}. */
export async function reportTelemetry(
  deps: ReportTelemetryDeps,
  input: ReportTelemetryInput,
): Promise<AppResult<null>> {
  const parsed = TelemetrySnapshotSchema.safeParse(input.snapshot);
  if (!parsed.success) return invalid(`Invalid telemetry snapshot: ${parsed.error.message}`);
  const result = await deps.telemetry.updateTelemetry(await authOf(input.credentials), parsed.data);
  return result.error ? fail(result.error) : ok(null);
}
