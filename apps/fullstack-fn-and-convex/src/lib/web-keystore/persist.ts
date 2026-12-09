/**
 * Outcome of asking the browser not to evict our IndexedDB under storage pressure.
 * Android Chrome grants it to installed PWAs and to sites it deems engaged;
 * without it the device keys can vanish and the device has to be paired again.
 */
export type PersistenceStatus = "already_persisted" | "granted" | "denied" | "unsupported";

export interface StorageManagerLike {
  persisted?: () => Promise<boolean>;
  persist?: () => Promise<boolean>;
}

/** Idempotent: safe to call on every launch. Never throws. */
export async function ensurePersistentStorage(
  manager: StorageManagerLike | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator.storage,
): Promise<PersistenceStatus> {
  if (manager?.persist === undefined) return "unsupported";
  try {
    if ((await manager.persisted?.()) === true) return "already_persisted";
    return (await manager.persist()) ? "granted" : "denied";
  } catch {
    return "denied";
  }
}

/** Plain-language warning for a status, or `null` when nothing needs saying. */
export function persistenceWarning(status: PersistenceStatus): string | null {
  switch (status) {
    case "denied":
      return "This browser did not promise to keep the device key. If it clears site data you will need to pair again from an owner device.";
    case "unsupported":
      return "This browser cannot protect stored keys from eviction. If it clears site data you will need to pair again.";
    default:
      return null;
  }
}
