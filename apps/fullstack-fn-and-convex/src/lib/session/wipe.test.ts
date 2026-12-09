import { describe, expect, it, vi } from "vitest";
import { createMemoryStorage, createWebKeyStore } from "../web-keystore/keyStore";
import { wipeLocalState } from "./wipe";

const credentials = {
  workspaceId: "ws_1",
  deviceId: "dev_1",
  deviceToken: "token-AAAAAAAAAAAAAAAAAAAAAAAA",
  workspaceKey: "key-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
  keyVersion: 1,
  convexUrl: "https://example-123.convex.cloud",
  role: "guest" as const,
  deviceName: "Web (PWA)",
};

describe("wipeLocalState", () => {
  it("clears the key store, web storage and every cache", async () => {
    const keyStore = createWebKeyStore(createMemoryStorage());
    await keyStore.save(credentials);
    const local = { clear: vi.fn() };
    const session = { clear: vi.fn() };
    const store = new Map([
      ["shell", 1],
      ["pages", 2],
    ]);
    const caches = {
      keys: async () => [...store.keys()],
      delete: async (name: string) => store.delete(name),
    };

    await wipeLocalState({ keyStore, local, session, caches });

    expect(await keyStore.load()).toBeNull();
    expect(local.clear).toHaveBeenCalledOnce();
    expect(session.clear).toHaveBeenCalledOnce();
    expect(store.size).toBe(0);
  });

  it("keeps wiping the other surfaces when one of them throws", async () => {
    const keyStore = createWebKeyStore(createMemoryStorage());
    await keyStore.save(credentials);
    const session = { clear: vi.fn() };
    await expect(
      wipeLocalState({
        keyStore,
        local: {
          clear: () => {
            throw new Error("blocked");
          },
        },
        session,
        caches: {
          keys: async () => {
            throw new Error("no caches");
          },
          delete: async () => false,
        },
      }),
    ).resolves.toBeUndefined();
    expect(session.clear).toHaveBeenCalledOnce();
    expect(await keyStore.load()).toBeNull();
  });

  it("works when the browser exposes nothing else", async () => {
    const keyStore = createWebKeyStore(createMemoryStorage());
    await expect(wipeLocalState({ keyStore })).resolves.toBeUndefined();
  });
});
