import { describe, expect, it } from "vitest";
import {
  MAX_FAILED_ATTEMPTS,
  PAIRING_TTL_MS,
  applyFailedAttempt,
  decidePurge,
  decideSubmit,
  effectiveStatus,
  shouldExpire,
  type SessionState,
} from "../convex/lib/pairingRules";

const open: SessionState = { status: "open", expiresAt: 1_000 + PAIRING_TTL_MS, failedAttempts: 0 };

describe("pairing rules", () => {
  it("applies the TTL to open and pending but not to approved", () => {
    expect(effectiveStatus(open, 1_000)).toBe("open");
    expect(effectiveStatus(open, open.expiresAt)).toBe("expired");
    expect(effectiveStatus({ ...open, status: "pending" }, open.expiresAt)).toBe("expired");
    expect(effectiveStatus({ ...open, status: "approved" }, open.expiresAt + 1)).toBe("approved");
    expect(effectiveStatus({ ...open, status: "cancelled" }, 0)).toBe("cancelled");
  });

  it("accepts only a live open session", () => {
    expect(decideSubmit(open, 1_000)).toEqual({ kind: "accept" });
    expect(decideSubmit(null, 1_000)).toMatchObject({ code: "PAIRING_CLOSED", wrongCode: true });
    expect(decideSubmit(open, open.expiresAt)).toMatchObject({
      code: "PAIRING_EXPIRED",
      markExpired: true,
      wrongCode: false,
    });
    expect(decideSubmit({ ...open, status: "expired" }, 0)).toMatchObject({
      code: "PAIRING_EXPIRED",
      markExpired: false,
    });
    expect(decideSubmit({ ...open, status: "pending" }, 1_000)).toMatchObject({
      code: "PAIRING_CLOSED",
    });
  });

  it("distinguishes a lockout from an owner cancel", () => {
    expect(
      decideSubmit({ ...open, status: "cancelled", failedAttempts: MAX_FAILED_ATTEMPTS }, 1_000),
    ).toMatchObject({ code: "PAIRING_LOCKED" });
    expect(decideSubmit({ ...open, status: "cancelled", failedAttempts: 1 }, 1_000)).toMatchObject({
      code: "PAIRING_CLOSED",
    });
  });

  it("cancels on the fifth failed attempt, not before", () => {
    let attempts = 0;
    const cancels: boolean[] = [];
    for (let i = 0; i < 5; i++) {
      const next = applyFailedAttempt(attempts);
      attempts = next.failedAttempts;
      cancels.push(next.cancel);
    }
    expect(cancels).toEqual([false, false, false, false, true]);
  });

  it("decides secret purges", () => {
    const base = { status: "approved", hasSecrets: true } as const;
    expect(decidePurge({ ...base, hasSecrets: false }, "claimed")).toBe("skip");
    expect(decidePurge(base, "unclaimed")).toBe("purgeAndRevoke");
    expect(decidePurge({ ...base, claimedAt: 5 }, "unclaimed")).toBe("skip");
    expect(decidePurge({ ...base, claimedAt: 5 }, "claimed")).toBe("purge");
  });

  it("only open and pending sessions are expirable", () => {
    expect(["open", "pending"].every((s) => shouldExpire(s as "open"))).toBe(true);
    expect(["approved", "cancelled", "expired"].some((s) => shouldExpire(s as "open"))).toBe(false);
  });
});
