import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import { toLocalCredentials, type WebCredentials } from "./credentials";
import { createIndexedDbStorage } from "./indexedDbStorage";
import { CREDENTIALS_KEY, createMemoryStorage, createWebKeyStore } from "./keyStore";

const credentials: WebCredentials = {
  workspaceId: "ws_1",
  deviceId: "dev_1",
  deviceToken: "token-AAAAAAAAAAAAAAAAAAAAAAAA",
  workspaceKey: "key-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
  keyVersion: 2,
  convexUrl: "https://example-123.convex.cloud",
};

describe("WebKeyStore over in-memory storage", () => {
  it("is empty before anything is saved", async () => {
    expect(await createWebKeyStore(createMemoryStorage()).load()).toBeNull();
  });

  it("round-trips valid credentials", async () => {
    const store = createWebKeyStore(createMemoryStorage());
    const saved = await store.save(credentials);
    expect(saved.error).toBeNull();
    expect(await store.load()).toEqual(credentials);
  });

  it("strips fields it does not own", async () => {
    const store = createWebKeyStore(createMemoryStorage());
    await store.save({ ...credentials, signPrivateKey: "leak" });
    expect(await store.load()).toEqual(credentials);
  });

  it("rejects invalid credentials without writing", async () => {
    const storage = createMemoryStorage();
    const store = createWebKeyStore(storage);
    const result = await store.save({ ...credentials, keyVersion: 0 });
    expect(result.error?.code).toBe("INVALID_CREDENTIALS");
    expect(await storage.get(CREDENTIALS_KEY)).toBeUndefined();
  });

  it("rejects a plain-http remote Convex URL", async () => {
    const result = await createWebKeyStore(createMemoryStorage()).save({
      ...credentials,
      convexUrl: "http://evil.example.com",
    });
    expect(result.error?.code).toBe("INVALID_CREDENTIALS");
  });

  it("treats a corrupt stored record as not paired", async () => {
    const storage = createMemoryStorage();
    await storage.set(CREDENTIALS_KEY, { workspaceId: "ws_1" });
    expect(await createWebKeyStore(storage).load()).toBeNull();
  });

  it("clears credentials", async () => {
    const store = createWebKeyStore(createMemoryStorage());
    await store.save(credentials);
    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it("reports a storage failure as an error result and never throws on load or clear", async () => {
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
    };
    const store = createWebKeyStore(broken);
    expect((await store.save(credentials)).error).toEqual({
      code: "STORAGE_ERROR",
      message: "quota",
    });
    expect(await store.load()).toBeNull();
    await expect(store.clear()).resolves.toBeUndefined();
  });
});

describe("IndexedDB storage glue", () => {
  it("persists across store instances over the same database", async () => {
    const factory = new IDBFactory();
    await createWebKeyStore(createIndexedDbStorage(factory, "t1")).save(credentials);
    expect(await createWebKeyStore(createIndexedDbStorage(factory, "t1")).load()).toEqual(
      credentials,
    );
  });

  it("keeps databases isolated by name and supports delete", async () => {
    const factory = new IDBFactory();
    const a = createWebKeyStore(createIndexedDbStorage(factory, "a"));
    const b = createWebKeyStore(createIndexedDbStorage(factory, "b"));
    await a.save(credentials);
    expect(await b.load()).toBeNull();
    await a.clear();
    expect(await a.load()).toBeNull();
  });
});

describe("toLocalCredentials", () => {
  it("widens to a guest device and keeps the fields the send path reads", () => {
    const local = toLocalCredentials(credentials);
    expect(local).toMatchObject({ ...credentials, role: "guest" });
  });
});
