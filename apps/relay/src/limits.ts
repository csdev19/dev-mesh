import type { RelayLimits } from "./types";

/** Mirrors the defaults in `.env.schema`. */
export const DEFAULT_LIMITS: RelayLimits = {
  maxBytesPerMinute: 6_000_000,
  idleTimeoutMs: 300_000,
  maxFrameBytes: 65_536,
};

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Reads the Varlock-validated values; anything unusable falls back to the default. */
export function limitsFromEnv(source: {
  readonly RELAY_MAX_BYTES_PER_MINUTE?: unknown;
  readonly RELAY_IDLE_TIMEOUT_MS?: unknown;
  readonly RELAY_MAX_FRAME_BYTES?: unknown;
}): RelayLimits {
  return {
    maxBytesPerMinute: positiveInt(
      source.RELAY_MAX_BYTES_PER_MINUTE,
      DEFAULT_LIMITS.maxBytesPerMinute,
    ),
    idleTimeoutMs: positiveInt(source.RELAY_IDLE_TIMEOUT_MS, DEFAULT_LIMITS.idleTimeoutMs),
    maxFrameBytes: positiveInt(source.RELAY_MAX_FRAME_BYTES, DEFAULT_LIMITS.maxFrameBytes),
  };
}
