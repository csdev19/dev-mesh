/**
 * Pure decision rules of the pairing state machine. No database, no clock:
 * `now` is always passed in, so every rule is unit-testable offline.
 *
 * States: open -> pending -> approved, with cancelled / expired as terminal
 * states reachable from open and pending. `expired` is also applied lazily:
 * a session whose `expiresAt` has passed is treated as expired even if the
 * scheduled sweep has not run yet.
 */

export const PAIRING_TTL_MS = 5 * 60_000;
export const MAX_FAILED_ATTEMPTS = 5;
/** Sealed secrets live at most this long after approval (unclaimed) or claim. */
export const SECRET_RETENTION_MS = 60_000;

export type PairingStatus = "open" | "pending" | "approved" | "cancelled" | "expired";

export interface SessionState {
  status: PairingStatus;
  expiresAt: number;
  failedAttempts: number;
}

/** Status after applying the TTL; `approved` sessions no longer expire. */
export function effectiveStatus(
  session: Pick<SessionState, "status" | "expiresAt">,
  now: number,
): PairingStatus {
  if ((session.status === "open" || session.status === "pending") && now >= session.expiresAt) {
    return "expired";
  }
  return session.status;
}

export type SubmitRejection = "PAIRING_CLOSED" | "PAIRING_EXPIRED" | "PAIRING_LOCKED";

export type SubmitDecision =
  | { kind: "accept" }
  | {
      kind: "reject";
      code: SubmitRejection;
      /** No session matched the code: it counts as a wrong guess. */
      wrongCode: boolean;
      /** The matched session is past its TTL but still marked open. */
      markExpired: boolean;
    };

/**
 * Decides what a join request does, given the session its `codeHash` matched
 * (or `null` when no session matched).
 */
export function decideSubmit(session: SessionState | null, now: number): SubmitDecision {
  if (session === null) {
    return { kind: "reject", code: "PAIRING_CLOSED", wrongCode: true, markExpired: false };
  }
  if (session.status === "cancelled") {
    // A cancel caused by the failed-attempt lockout stays distinguishable
    // from an owner cancel, and the real code never works again.
    const code =
      session.failedAttempts >= MAX_FAILED_ATTEMPTS ? "PAIRING_LOCKED" : "PAIRING_CLOSED";
    return { kind: "reject", code, wrongCode: false, markExpired: false };
  }
  const status = effectiveStatus(session, now);
  if (status === "expired") {
    return {
      kind: "reject",
      code: "PAIRING_EXPIRED",
      wrongCode: false,
      markExpired: session.status !== "expired",
    };
  }
  if (status === "open") return { kind: "accept" };
  // pending (single-use) or approved
  return { kind: "reject", code: "PAIRING_CLOSED", wrongCode: false, markExpired: false };
}

/** Result of one wrong guess against an open session. */
export function applyFailedAttempt(failedAttempts: number): {
  failedAttempts: number;
  cancel: boolean;
} {
  const next = failedAttempts + 1;
  return { failedAttempts: next, cancel: next >= MAX_FAILED_ATTEMPTS };
}

export type PurgeReason = "unclaimed" | "claimed";
export type PurgeDecision = "skip" | "purge" | "purgeAndRevoke";

/**
 * `unclaimed`: scheduled at approval time as a safety net. If the joiner never
 * acknowledged, the sealed key is dropped and the orphan device is revoked
 * (nobody holds its token). If the claim already happened, the claim's own
 * purge handles it.
 * `claimed`: scheduled by `ackClaim`; always purges.
 */
export function decidePurge(
  session: { status: PairingStatus; claimedAt?: number | undefined; hasSecrets: boolean },
  reason: PurgeReason,
): PurgeDecision {
  if (!session.hasSecrets) return "skip";
  if (reason === "claimed") return "purge";
  if (session.claimedAt !== undefined) return "skip";
  return session.status === "approved" ? "purgeAndRevoke" : "purge";
}

/** True when `expireSession` should move the session to `expired`. */
export function shouldExpire(status: PairingStatus): boolean {
  return status === "open" || status === "pending";
}
