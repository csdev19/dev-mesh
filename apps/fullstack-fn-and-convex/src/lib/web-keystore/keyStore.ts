import { WebCredentialsSchema, type WebCredentials } from "./credentials";

/** Minimal async key-value surface; IndexedDB in the browser, a `Map` in tests. */
export interface KeyValueStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
}

export const CREDENTIALS_KEY = "credentials";

export type KeyStoreResult<T> =
  | { readonly data: T; readonly error: null }
  | {
      readonly data: null;
      readonly error: {
        readonly code: "INVALID_CREDENTIALS" | "STORAGE_ERROR";
        readonly message: string;
      };
    };

/**
 * Typed access to the browser device credentials. Reads never throw: a missing,
 * corrupt or schema-invalid record is "not paired", so the UI shows the pairing
 * prompt instead of crashing on stale data.
 */
export interface WebKeyStore {
  load(): Promise<WebCredentials | null>;
  save(credentials: unknown): Promise<KeyStoreResult<WebCredentials>>;
  clear(): Promise<void>;
}

export function createWebKeyStore(storage: KeyValueStorage): WebKeyStore {
  return {
    async load() {
      let raw: unknown;
      try {
        raw = await storage.get(CREDENTIALS_KEY);
      } catch {
        return null;
      }
      const parsed = WebCredentialsSchema.safeParse(raw);
      return parsed.success ? parsed.data : null;
    },

    async save(credentials) {
      const parsed = WebCredentialsSchema.safeParse(credentials);
      if (!parsed.success) {
        return {
          data: null,
          error: { code: "INVALID_CREDENTIALS", message: parsed.error.message },
        };
      }
      try {
        await storage.set(CREDENTIALS_KEY, parsed.data);
      } catch (error) {
        return {
          data: null,
          error: {
            code: "STORAGE_ERROR",
            message: error instanceof Error ? error.message : "Could not write credentials",
          },
        };
      }
      return { data: parsed.data, error: null };
    },

    async clear() {
      try {
        await storage.delete(CREDENTIALS_KEY);
      } catch {
        // Nothing to clear when the storage is unavailable.
      }
    },
  };
}

/** In-memory storage for tests and for environments without IndexedDB. */
export function createMemoryStorage(): KeyValueStorage {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => map.get(key),
    set: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => {
      map.delete(key);
    },
  };
}
