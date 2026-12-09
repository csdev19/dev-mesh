/** Refills continuously at `capacity` per minute; starts full, so one minute of burst is allowed. */
export interface TokenBucket {
  /** True and deducts when `amount` fits; false (and no deduction) when the room is over quota. */
  take(amount: number, nowMs: number): boolean;
}

export function createTokenBucket(capacity: number, startMs: number): TokenBucket {
  let tokens = capacity;
  let lastMs = startMs;
  return {
    take(amount, nowMs) {
      const elapsed = Math.max(0, nowMs - lastMs);
      lastMs = Math.max(lastMs, nowMs);
      tokens = Math.min(capacity, tokens + (elapsed * capacity) / 60_000);
      if (amount > tokens) return false;
      tokens -= amount;
      return true;
    },
  };
}
