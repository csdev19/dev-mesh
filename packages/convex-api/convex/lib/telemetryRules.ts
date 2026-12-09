import type { Doc } from "../_generated/dataModel";
import { MeshFailure } from "./errors";

/**
 * Pure telemetry throttling and validation (docs/architecture/03-data-model.md,
 * "Realtime & Bandwidth Budgets"). Unit-testable without a backend.
 */

/** A device may write telemetry at most once per this window, whatever changed. */
export const MIN_TELEMETRY_INTERVAL_MS = 25_000;
/** An unchanged snapshot is still refreshed this often so `updatedAt` stays meaningful. */
export const TELEMETRY_REFRESH_MS = 120_000;
/** Samples closer than this (in percentage points) to the stored ones are not worth a write. */
export const TELEMETRY_DELTA_PCT = 5;
export const MAX_ACTIVE_RUNS = 1_000;

export interface TelemetryInput {
  cpuPct: number;
  memPct: number;
  gpu?: { utilPct?: number | undefined } | undefined;
  tailscaleHost?: string | undefined;
  activeRuns: number;
}

export type StoredTelemetry = NonNullable<Doc<"devices">["telemetry"]>;

function requirePercent(value: number, field: string): void {
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new MeshFailure("INVALID_ARGUMENT", `${field} must be between 0 and 100.`);
  }
}

export function validateTelemetry(input: TelemetryInput): void {
  requirePercent(input.cpuPct, "cpuPct");
  requirePercent(input.memPct, "memPct");
  if (input.gpu?.utilPct !== undefined) requirePercent(input.gpu.utilPct, "gpu.utilPct");
  if (
    !Number.isSafeInteger(input.activeRuns) ||
    input.activeRuns < 0 ||
    input.activeRuns > MAX_ACTIVE_RUNS
  ) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `activeRuns must be an integer between 0 and ${MAX_ACTIVE_RUNS}.`,
    );
  }
  if (
    input.tailscaleHost !== undefined &&
    (input.tailscaleHost.length === 0 || input.tailscaleHost.length > 253)
  ) {
    throw new MeshFailure("INVALID_ARGUMENT", "tailscaleHost must be 1-253 characters.");
  }
}

export function toSnapshot(input: TelemetryInput, now: number): StoredTelemetry {
  return {
    cpuPct: input.cpuPct,
    memPct: input.memPct,
    gpuAvailable: input.gpu !== undefined,
    ...(input.gpu?.utilPct !== undefined ? { gpuUtilPct: input.gpu.utilPct } : {}),
    activeRuns: input.activeRuns,
    updatedAt: now,
  };
}

export type TelemetryDecision = "write" | "throttled" | "unchanged";

/**
 * - `throttled`: the previous write is younger than {@link MIN_TELEMETRY_INTERVAL_MS}.
 * - `unchanged`: nothing meaningful moved and the stored sample is still fresh.
 * - `write`: otherwise.
 * `hostChanged` (a new `tailscaleHost`) always forces a write once the interval allows it.
 */
export function decideTelemetry(
  previous: StoredTelemetry | undefined,
  next: StoredTelemetry,
  hostChanged: boolean,
): TelemetryDecision {
  if (previous === undefined) return "write";
  const age = next.updatedAt - previous.updatedAt;
  if (age >= 0 && age < MIN_TELEMETRY_INTERVAL_MS) return "throttled";
  if (hostChanged || age < 0 || age >= TELEMETRY_REFRESH_MS) return "write";
  const gpuMoved =
    previous.gpuAvailable !== next.gpuAvailable ||
    Math.abs((previous.gpuUtilPct ?? 0) - (next.gpuUtilPct ?? 0)) >= TELEMETRY_DELTA_PCT;
  const moved =
    Math.abs(previous.cpuPct - next.cpuPct) >= TELEMETRY_DELTA_PCT ||
    Math.abs(previous.memPct - next.memPct) >= TELEMETRY_DELTA_PCT ||
    previous.activeRuns !== next.activeRuns ||
    gpuMoved;
  return moved ? "write" : "unchanged";
}
