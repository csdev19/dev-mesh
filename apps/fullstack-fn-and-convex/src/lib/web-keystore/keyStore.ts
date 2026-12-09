import type { PinnedDevice } from "@dev-mesh/domain/repositories";
import { Base64UrlSchema, DeviceRoleSchema } from "@dev-mesh/domain/schemas";
import { z } from "zod";
import {
  STORED_SCHEMA_VERSION,
  WebCredentialsSchema,
  isLegacyRecord,
  migrateStoredRecord,
  type WebCredentials,
} from "./credentials";

/** Minimal async key-value surface; IndexedDB in the browser, a `Map` in tests. */
export interface KeyValueStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  /** Removes the whole database, not only known keys. Optional: a `Map` has nothing to drop. */
  destroy?(): Promise<void>;
}

export const CREDENTIALS_KEY = "credentials";
export const TRUST_KEY = "trust";

export type KeyStoreResult<T> =
  | { readonly data: T; readonly error: null }
  | {
      readonly data: null;
      readonly error: {
        readonly code: "INVALID_CREDENTIALS" | "STORAGE_ERROR";
        readonly message: string;
      };
    };

const PinnedDeviceSchema = z.object({
  deviceId: z.string().min(1),
  name: z.string(),
  role: DeviceRoleSchema,
  signPublicKey: Base64UrlSchema,
  exchangePublicKey: Base64UrlSchema.optional(),
});
const TrustRecordSchema = z.record(z.string(), PinnedDeviceSchema);

/**
 * Typed access to the browser device's secrets: its credentials (role, workspace
 * key, device token, signing key) and the owner-pinned trust data that only a
 * human-verified pairing may write (`docs/architecture/02-security-and-crypto.md`,
 * "Pinning"). Reads never throw: a missing, corrupt or schema-invalid record is
 * "not paired", so the UI shows the pairing prompt instead of crashing on stale data.
 */
export interface WebKeyStore {
  /** Credentials, upgrading and rewriting a Stage 2 record on the way. */
  load(): Promise<WebCredentials | null>;
  save(credentials: unknown): Promise<KeyStoreResult<WebCredentials>>;
  getPin(deviceId: string): Promise<PinnedDevice | null>;
  pin(device: PinnedDevice): Promise<KeyStoreResult<PinnedDevice>>;
  /** Forgets the credentials and every pin. Best effort; never throws. */
  clear(): Promise<void>;
  /** {@link clear}, then drops the database itself. The sign-out path. */
  wipe(): Promise<void>;
}

function storageError(error: unknown, fallback: string) {
  return {
    code: "STORAGE_ERROR" as const,
    message: error instanceof Error ? error.message : fallback,
  };
}

export function createWebKeyStore(storage: KeyValueStorage): WebKeyStore {
  const readPins = async (): Promise<Record<string, PinnedDevice>> => {
    let raw: unknown;
    try {
      raw = await storage.get(TRUST_KEY);
    } catch {
      return {};
    }
    const parsed = TrustRecordSchema.safeParse(raw);
    return parsed.success ? (parsed.data as Record<string, PinnedDevice>) : {};
  };

  const clear = async () => {
    for (const key of [CREDENTIALS_KEY, TRUST_KEY]) {
      try {
        await storage.delete(key);
      } catch {
        // Nothing to clear when the storage is unavailable.
      }
    }
  };

  return {
    async load() {
      let raw: unknown;
      try {
        raw = await storage.get(CREDENTIALS_KEY);
      } catch {
        return null;
      }
      const credentials = migrateStoredRecord(raw);
      if (credentials !== null && isLegacyRecord(raw)) {
        try {
          await storage.set(CREDENTIALS_KEY, {
            ...credentials,
            schemaVersion: STORED_SCHEMA_VERSION,
          });
        } catch {
          // The upgraded copy is still returned; the next load tries the write again.
        }
      }
      return credentials;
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
        await storage.set(CREDENTIALS_KEY, {
          ...parsed.data,
          schemaVersion: STORED_SCHEMA_VERSION,
        });
      } catch (error) {
        return { data: null, error: storageError(error, "Could not write credentials") };
      }
      return { data: parsed.data, error: null };
    },

    async getPin(deviceId) {
      return (await readPins())[deviceId] ?? null;
    },

    async pin(device) {
      const parsed = PinnedDeviceSchema.safeParse(device);
      if (!parsed.success) {
        return {
          data: null,
          error: { code: "INVALID_CREDENTIALS", message: parsed.error.message },
        };
      }
      try {
        const pins = await readPins();
        await storage.set(TRUST_KEY, { ...pins, [parsed.data.deviceId]: parsed.data });
      } catch (error) {
        return { data: null, error: storageError(error, "Could not write the trust pin") };
      }
      return { data: parsed.data as PinnedDevice, error: null };
    },

    clear,

    async wipe() {
      await clear();
      try {
        await storage.destroy?.();
      } catch {
        // Deleting the database can be blocked by another tab; the keys are already gone.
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
    destroy: async () => {
      map.clear();
    },
  };
}
