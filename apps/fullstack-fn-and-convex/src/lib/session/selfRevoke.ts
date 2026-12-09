import type { DeviceAuth, MeshResult } from "@dev-mesh/domain/repositories";

/** Longest a sign-out waits for the control plane before wiping anyway. */
export const SELF_REVOKE_TIMEOUT_MS = 3_000;

export type SelfRevokeOutcome = "revoked" | "refused" | "failed" | "timeout";

/**
 * Signing out should also close the door behind this browser: the device token
 * stops working the moment its own revoke lands, so a copy of the wiped
 * credentials is worthless. It is best effort by design. The control plane may
 * refuse (the last active owner cannot be revoked; guests and runners cannot
 * revoke), the network may be down, and none of that may keep the person signed
 * in: this resolves, never throws, and gives up after `timeoutMs`.
 */
export async function selfRevokeBestEffort(
  plane: { revokeDevice(auth: DeviceAuth, deviceId: string): MeshResult<void> },
  auth: DeviceAuth,
  deviceId: string,
  timeoutMs: number = SELF_REVOKE_TIMEOUT_MS,
): Promise<SelfRevokeOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const attempt = (async (): Promise<SelfRevokeOutcome> => {
    try {
      const result = await plane.revokeDevice(auth, deviceId);
      return result.error === null ? "revoked" : "refused";
    } catch {
      return "failed";
    }
  })();
  try {
    return await Promise.race([attempt, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
