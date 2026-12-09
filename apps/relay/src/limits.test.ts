import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS, limitsFromEnv } from "./limits";
import { createTokenBucket } from "./tokenBucket";

describe("limitsFromEnv", () => {
  it("reads valid values and falls back for anything unusable", () => {
    expect(
      limitsFromEnv({
        RELAY_MAX_BYTES_PER_MINUTE: 1000,
        RELAY_IDLE_TIMEOUT_MS: 5000,
        RELAY_MAX_FRAME_BYTES: 2048,
      }),
    ).toEqual({ maxBytesPerMinute: 1000, idleTimeoutMs: 5000, maxFrameBytes: 2048 });
    expect(
      limitsFromEnv({
        RELAY_MAX_BYTES_PER_MINUTE: -1,
        RELAY_IDLE_TIMEOUT_MS: "300",
        RELAY_MAX_FRAME_BYTES: 1.5,
      }),
    ).toEqual(DEFAULT_LIMITS);
  });
});

describe("token bucket", () => {
  it("starts full, refuses overdraw without deducting, and refills linearly up to capacity", () => {
    const bucket = createTokenBucket(600, 0);
    expect(bucket.take(600, 0)).toBe(true);
    expect(bucket.take(1, 0)).toBe(false);
    expect(bucket.take(10, 1000)).toBe(true);
    expect(bucket.take(1, 1000)).toBe(false);
    expect(bucket.take(600, 10 * 60_000)).toBe(true);
    expect(bucket.take(1, 10 * 60_000 - 5)).toBe(false);
  });
});
