import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
  LegacyWebCredentialsSchema,
  STORED_SCHEMA_VERSION,
  WEB_DEVICE_NAME,
  migrateStoredRecord,
  toLocalCredentials,
  type WebCredentials,
} from "./credentials";
import { createIndexedDbStorage } from "./indexedDbStorage";
import { CREDENTIALS_KEY, TRUST_KEY, createMemoryStorage, createWebKeyStore } from "./keyStore";
import { ensurePersistentStorage, persistenceWarning } from "./persist";
import { asCredentialStore, asTrustStore } from "./portAdapters";

const legacy = {
  workspaceId: "ws_1",
  deviceId: "dev_1",
  deviceToken: "token-AAAAAAAAAAAAAAAAAAAAAAAA",
  workspaceKey: "key-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
  keyVersion: 2,
  convexUrl: "https://example-123.convex.cloud",
};

const owner: WebCredentials = {
  ...legacy,
  role: "owner",
  deviceName: "Pixel",
  signPublicKey: "pub-CCCCCCCCCCCCCCCC",
  signPrivateKey: "priv-DDDDDDDDDDDDDDDD",
  exchangePrivateKey: "xpriv-EEEEEEEEEEEEEEE",
};

const guest: WebCredentials = { ...legacy, role: "guest", deviceName: WEB_DEVICE_NAME };

const pin = {
  deviceId: "dev_owner",
  name: "goodspeed",
  role: "owner" as const,
  signPublicKey: "pub-FFFFFFFFFFFFFFFF",
  exchangePublicKey: "xpub-GGGGGGGGGGGGGGG",
};

describe("WebKeyStore over in-memory storage", () => {
  it("is empty before anything is saved", async () => {
    expect(await createWebKeyStore(createMemoryStorage()).load()).toBeNull();
  });

  it("round-trips an owner record with its role, signing key and exchange key", async () => {
    const store = createWebKeyStore(createMemoryStorage());
    expect((await store.save(owner)).error).toBeNull();
    expect(await store.load()).toEqual(owner);
  });

  it("writes a versioned record", async () => {
    const storage = createMemoryStorage();
    await createWebKeyStore(storage).save(owner);
    expect(await storage.get(CREDENTIALS_KEY)).toMatchObject({
      schemaVersion: STORED_SCHEMA_VERSION,
      role: "owner",
    });
  });

  it("allows a guest without a signing key but not an owner or runner", async () => {
    const store = createWebKeyStore(createMemoryStorage());
    expect((await store.save(guest)).error).toBeNull();
    for (const role of ["owner", "runner"] as const) {
      const { signPrivateKey: _drop, ...noPrivate } = owner;
      const result = await store.save({ ...noPrivate, role });
      expect(result.error?.code).toBe("INVALID_CREDENTIALS");
    }
  });

  it("rejects invalid credentials without writing", async () => {
    const storage = createMemoryStorage();
    const result = await createWebKeyStore(storage).save({ ...owner, keyVersion: 0 });
    expect(result.error?.code).toBe("INVALID_CREDENTIALS");
    expect(await storage.get(CREDENTIALS_KEY)).toBeUndefined();
  });

  it("rejects a plain-http remote Convex URL", async () => {
    const result = await createWebKeyStore(createMemoryStorage()).save({
      ...owner,
      convexUrl: "http://evil.example.com",
    });
    expect(result.error?.code).toBe("INVALID_CREDENTIALS");
  });

  it("treats a corrupt stored record as not paired", async () => {
    const storage = createMemoryStorage();
    await storage.set(CREDENTIALS_KEY, { workspaceId: "ws_1" });
    expect(await createWebKeyStore(storage).load()).toBeNull();
  });

  it("reports a storage failure as an error result and never throws on load, clear or wipe", async () => {
    const broken = {
      get: async () => {
        throw new Error("boom");
      },
      set: async () => {
        throw new Error("quota");
      },
      delete: async () => {
        throw new Error("boom");
      },
      destroy: async () => {
        throw new Error("blocked");
      },
    };
    const store = createWebKeyStore(broken);
    expect((await store.save(owner)).error).toEqual({ code: "STORAGE_ERROR", message: "quota" });
    expect((await store.pin(pin)).error?.code).toBe("STORAGE_ERROR");
    expect(await store.load()).toBeNull();
    expect(await store.getPin("dev_owner")).toBeNull();
    await expect(store.clear()).resolves.toBeUndefined();
    await expect(store.wipe()).resolves.toBeUndefined();
  });
});

describe("migration from the Stage 2 record", () => {
  it("upgrades an unversioned record to a guest and persists the upgrade", async () => {
    const storage = createMemoryStorage();
    await storage.set(CREDENTIALS_KEY, legacy);
    const store = createWebKeyStore(storage);

    expect(await store.load()).toEqual(guest);
    expect(await storage.get(CREDENTIALS_KEY)).toEqual({
      ...guest,
      schemaVersion: STORED_SCHEMA_VERSION,
    });
    // Second load reads the upgraded record and returns the same thing.
    expect(await store.load()).toEqual(guest);
  });

  it("accepts exactly what Stage 2 wrote and nothing more", () => {
    expect(LegacyWebCredentialsSchema.safeParse(legacy).success).toBe(true);
    expect(migrateStoredRecord({ ...legacy, keyVersion: "2" })).toBeNull();
    expect(migrateStoredRecord(null)).toBeNull();
  });

  it("keeps working when the upgraded record cannot be written back", async () => {
    const storage = {
      ...createMemoryStorage(),
      get: async () => legacy,
      set: async () => {
        throw new Error("quota");
      },
    };
    expect(await createWebKeyStore(storage).load()).toEqual(guest);
  });
});

describe("trust pins", () => {
  it("stores and returns an owner pin", async () => {
    const store = createWebKeyStore(createMemoryStorage());
    expect((await store.pin(pin)).error).toBeNull();
    expect(await store.getPin("dev_owner")).toEqual(pin);
    expect(await store.getPin("other")).toBeNull();
  });

  it("is exposed to the use cases through ITrustStore and ICredentialStore", async () => {
    const store = createWebKeyStore(createMemoryStorage());
    await asTrustStore(store).pin(pin);
    expect(await asTrustStore(store).get("dev_owner")).toEqual(pin);

    const credentials = asCredentialStore(store);
    expect((await credentials.save(toLocalCredentials(owner))).error).toBeNull();
    expect((await credentials.load()).data).toMatchObject({ role: "owner", deviceId: "dev_1" });
    const rejected = await credentials.save({ ...toLocalCredentials(owner), keyVersion: 0 });
    expect(rejected.error?.code).toBe("INVALID_CREDENTIALS");
  });
});

describe("host keys seen on first attach", () => {
  it("keeps the first key per workspace and device and refuses a different one", async () => {
    const store = createWebKeyStore(createMemoryStorage());
    expect(await store.getHostKey("ws_1", "dev_host")).toBeNull();
    expect((await store.pinHostKey("ws_1", "dev_host", pin.signPublicKey, 1)).error).toBeNull();
    // Re-pinning the same key is harmless; a different key never replaces it.
    expect((await store.pinHostKey("ws_1", "dev_host", pin.signPublicKey, 2)).error).toBeNull();
    const other = await store.pinHostKey("ws_1", "dev_host", "other-key_123", 3);
    expect(other.error?.code).toBe("INVALID_CREDENTIALS");
    expect(await store.getHostKey("ws_1", "dev_host")).toBe(pin.signPublicKey);
    expect(await store.getHostKey("ws_2", "dev_host")).toBeNull();
    expect(await store.getPin("dev_host")).toBeNull();
  });
});

describe("wipe", () => {
  it("clears credentials and pins", async () => {
    const storage = createMemoryStorage();
    const store = createWebKeyStore(storage);
    await store.save(owner);
    await store.pin(pin);
    await store.pinHostKey("ws_1", "dev_host", pin.signPublicKey, 1);
    await store.clear();
    expect(await store.load()).toBeNull();
    expect(await store.getPin("dev_owner")).toBeNull();
    expect(await store.getHostKey("ws_1", "dev_host")).toBeNull();
  });

  it("deletes the whole IndexedDB database, not only the known keys", async () => {
    const factory = new IDBFactory();
    const store = createWebKeyStore(createIndexedDbStorage(factory, "w"));
    await store.save(owner);
    await store.pin(pin);
    expect((await factory.databases()).map((db) => db.name)).toContain("w");

    await store.wipe();
    expect((await factory.databases()).map((db) => db.name)).not.toContain("w");
    // The store is usable again afterwards (a re-pair on the same tab).
    expect(await store.load()).toBeNull();
    expect((await store.save(guest)).error).toBeNull();
  });

  it("leaves nothing under either key in memory storage", async () => {
    const storage = createMemoryStorage();
    const store = createWebKeyStore(storage);
    await store.save(owner);
    await store.pin(pin);
    await store.wipe();
    expect(await storage.get(CREDENTIALS_KEY)).toBeUndefined();
    expect(await storage.get(TRUST_KEY)).toBeUndefined();
  });
});

describe("IndexedDB storage glue", () => {
  it("persists across store instances over the same database", async () => {
    const factory = new IDBFactory();
    await createWebKeyStore(createIndexedDbStorage(factory, "t1")).save(owner);
    expect(await createWebKeyStore(createIndexedDbStorage(factory, "t1")).load()).toEqual(owner);
  });

  it("keeps databases isolated by name", async () => {
    const factory = new IDBFactory();
    const a = createWebKeyStore(createIndexedDbStorage(factory, "a"));
    const b = createWebKeyStore(createIndexedDbStorage(factory, "b"));
    await a.save(owner);
    expect(await b.load()).toBeNull();
    await a.clear();
    expect(await a.load()).toBeNull();
  });
});

describe("toLocalCredentials", () => {
  it("keeps the role and real signing key of a paired device", () => {
    expect(toLocalCredentials(owner)).toMatchObject({
      role: "owner",
      signPrivateKey: owner.signPrivateKey,
    });
  });

  it("fills placeholders only for a migrated guest", () => {
    expect(toLocalCredentials(guest)).toMatchObject({
      role: "guest",
      signPublicKey: "unused",
      signPrivateKey: "unused",
    });
  });
});

describe("ensurePersistentStorage", () => {
  it("reports unsupported without a storage manager", async () => {
    expect(await ensurePersistentStorage(undefined)).toBe("unsupported");
    expect(await ensurePersistentStorage({})).toBe("unsupported");
  });

  it("does not ask again when already persisted", async () => {
    let asked = false;
    const status = await ensurePersistentStorage({
      persisted: async () => true,
      persist: async () => {
        asked = true;
        return true;
      },
    });
    expect(status).toBe("already_persisted");
    expect(asked).toBe(false);
  });

  it("requests persistence and reports the answer", async () => {
    expect(
      await ensurePersistentStorage({ persisted: async () => false, persist: async () => true }),
    ).toBe("granted");
    expect(
      await ensurePersistentStorage({ persisted: async () => false, persist: async () => false }),
    ).toBe("denied");
  });

  it("treats a throwing manager as denied and warns for denied and unsupported only", async () => {
    const status = await ensurePersistentStorage({
      persist: async () => {
        throw new Error("nope");
      },
    });
    expect(status).toBe("denied");
    expect(persistenceWarning("denied")).toMatch(/pair again/);
    expect(persistenceWarning("unsupported")).toMatch(/pair again/);
    expect(persistenceWarning("granted")).toBeNull();
    expect(persistenceWarning("already_persisted")).toBeNull();
  });
});
