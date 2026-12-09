import type { WebKeyStore } from "../web-keystore/keyStore";

/** The browser surfaces a sign-out clears, injectable so tests need no real browser. */
export interface WipeTargets {
  readonly keyStore: WebKeyStore;
  readonly local?: Pick<Storage, "clear"> | undefined;
  readonly session?: Pick<Storage, "clear"> | undefined;
  readonly caches?: Pick<CacheStorage, "keys" | "delete"> | undefined;
}

/**
 * Removes everything this device holds about the workspace: the key store (the
 * workspace key, the device token, the signing key and every pin) and the
 * database itself, then the web storage and caches a page may have filled. It
 * never throws: a surface that fails to clear must not stop the others, and the
 * person signing out must end up signed out.
 */
export async function wipeLocalState(targets: WipeTargets): Promise<void> {
  const steps: Array<() => void | Promise<void>> = [
    () => targets.keyStore.wipe(),
    () => targets.local?.clear(),
    () => targets.session?.clear(),
    async () => {
      const cacheStorage = targets.caches;
      if (cacheStorage === undefined) return;
      const names = await cacheStorage.keys();
      await Promise.all(names.map((name) => cacheStorage.delete(name)));
    },
  ];
  for (const step of steps) {
    try {
      await step();
    } catch {
      // Best effort by design; see above.
    }
  }
}

/** The real browser surfaces, each absent where the browser blocks it. */
export function browserWipeTargets(keyStore: WebKeyStore): WipeTargets {
  const safe = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch {
      return undefined;
    }
  };
  return {
    keyStore,
    local: safe(() => globalThis.localStorage),
    session: safe(() => globalThis.sessionStorage),
    caches: safe(() => globalThis.caches),
  };
}
