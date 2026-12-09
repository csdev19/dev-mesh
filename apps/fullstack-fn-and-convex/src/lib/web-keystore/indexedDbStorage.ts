import { createWebKeyStore, type KeyValueStorage, type WebKeyStore } from "./keyStore";

const DB_NAME = "dev-mesh";
const STORE_NAME = "keystore";

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

/**
 * IndexedDB glue for {@link KeyValueStorage}. It holds no logic beyond opening
 * the database and mapping three calls; validation lives in `keyStore.ts`.
 * The factory is injectable so tests can pass `fake-indexeddb`.
 */
export function createIndexedDbStorage(
  factory: IDBFactory,
  dbName: string = DB_NAME,
): KeyValueStorage {
  let opened: Promise<IDBDatabase> | null = null;
  const open = () => {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = factory.open(dbName, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE_NAME)) {
          req.result.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Could not open IndexedDB"));
    });
    return opened;
  };
  const store = async (mode: IDBTransactionMode) =>
    (await open()).transaction(STORE_NAME, mode).objectStore(STORE_NAME);

  return {
    get: async (key) => request((await store("readonly")).get(key)),
    set: async (key, value) => {
      await request((await store("readwrite")).put(value, key));
    },
    delete: async (key) => {
      await request((await store("readwrite")).delete(key));
    },
    destroy: async () => {
      // Close our own connection first: a deletion waits for every open one.
      if (opened !== null) (await opened.catch(() => null))?.close();
      opened = null;
      await new Promise<void>((resolve, reject) => {
        const req = factory.deleteDatabase(dbName);
        req.onsuccess = () => resolve();
        req.onerror = () => reject(req.error ?? new Error("Could not delete IndexedDB"));
        req.onblocked = () => resolve();
      });
    },
  };
}

let browserStore: WebKeyStore | null = null;

/** The browser's key store, or `null` when IndexedDB is unavailable (SSR, private modes). */
export function getBrowserKeyStore(): WebKeyStore | null {
  if (typeof indexedDB === "undefined") return null;
  browserStore ??= createWebKeyStore(createIndexedDbStorage(indexedDB));
  return browserStore;
}
