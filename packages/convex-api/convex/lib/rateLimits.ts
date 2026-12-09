import { HOUR, MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { components } from "../_generated/api";

/**
 * `pairingSubmit` and `workspaceCreate` are global limits for the two
 * unauthenticated entry points. Callers have no
 * identity, so the buckets are singletons; they bound spam, while the
 * `failedAttempts >= 5` lockout bounds guessing.
 *
 * Always call `limit(..., { throws: false })` and return the failure as data:
 * the component's consumption is transactional, so a throwing mutation would
 * roll the counter back and the limit would never trigger.
 */
export const rateLimiter = new RateLimiter(components.rateLimiter, {
  pairingSubmit: { kind: "token bucket", rate: 20, period: MINUTE, capacity: 20 },
  workspaceCreate: { kind: "token bucket", rate: 30, period: HOUR, capacity: 10 },
  // Per authenticated device (key = device id): abuse bounds, not quotas.
  inboxSend: { kind: "token bucket", rate: 30, period: MINUTE, capacity: 30 },
  // Remote actions: triggers are owner taps (a burst of 10 then 10/min); catalog
  // writes are host syncs and owner edits.
  actionTrigger: { kind: "token bucket", rate: 10, period: MINUTE, capacity: 10 },
  actionEdit: { kind: "token bucket", rate: 30, period: MINUTE, capacity: 30 },
  // Directory pushes (sessions/previews) per device: a daemon snapshot every ~30 s plus bursts.
  directoryUpsert: { kind: "token bucket", rate: 30, period: MINUTE, capacity: 60 },
  presenceHeartbeat: { kind: "token bucket", rate: 60, period: MINUTE, capacity: 60 },
});
