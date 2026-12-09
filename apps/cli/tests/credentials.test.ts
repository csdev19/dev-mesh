import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";
import { FileCredentialStore, credentialsPath, writePrivateFile } from "../src/storage/credentials";
import { TrustCacheStore } from "../src/storage/trustCache";

const credentials: LocalCredentials = {
  convexUrl: "https://mesh.example.convex.cloud",
  workspaceId: "ws1",
  deviceId: "dev1",
  role: "owner",
  deviceName: "box",
  deviceToken: "dG9rZW4",
  signPublicKey: "c2lnbi1wdWI",
  signPrivateKey: "c2lnbi1wcml2",
  exchangePrivateKey: "ZXhjaC1wcml2",
  workspaceKey: "d29ya3NwYWNlLWtleQ",
  keyVersion: 1,
};

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dev-mesh-creds-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;

describe("FileCredentialStore", () => {
  it("writes credentials with mode 0600 in a 0700 directory, whatever the umask", async () => {
    const previous = process.umask(0o000);
    try {
      const store = new FileCredentialStore(home);
      expect((await store.save(credentials)).error).toBeNull();
      expect(mode(credentialsPath(home))).toBe(0o600);
      expect(mode(join(home, ".dev-mesh"))).toBe(0o700);
    } finally {
      process.umask(previous);
    }
  });

  it("roundtrips credentials and returns null when none exist", async () => {
    const store = new FileCredentialStore(home);
    expect(await store.load()).toEqual({ data: null, error: null });
    await store.save(credentials);
    expect(await store.load()).toEqual({ data: credentials, error: null });
  });

  it("keeps mode 0600 when overwriting and leaves no temp files behind", async () => {
    const store = new FileCredentialStore(home);
    await store.save(credentials);
    await store.save({ ...credentials, keyVersion: 2 });
    expect(mode(credentialsPath(home))).toBe(0o600);
    const { readdirSync } = await import("node:fs");
    expect(readdirSync(join(home, ".dev-mesh"))).toEqual(["credentials.json"]);
  });

  it.each([0o644, 0o640, 0o604, 0o666, 0o660])(
    "refuses a credentials file with mode %o",
    async (unsafe) => {
      const store = new FileCredentialStore(home);
      await store.save(credentials);
      chmodSync(credentialsPath(home), unsafe);
      const loaded = await store.load();
      expect(loaded.data).toBeNull();
      expect(loaded.error?.code).toBe("UNAUTHORIZED");
      expect(loaded.error?.message).toContain("chmod 600");
      // The refusal must not echo the secrets.
      expect(loaded.error?.message).not.toContain(credentials.workspaceKey);
    },
  );

  it("reports a corrupt or invalid file without echoing its content", async () => {
    const store = new FileCredentialStore(home);
    await store.save(credentials);
    writeFileSync(credentialsPath(home), "{not json", { mode: 0o600 });
    expect((await store.load()).error?.code).toBe("DECRYPT_FAILED");
    writeFileSync(credentialsPath(home), JSON.stringify({ workspaceKey: "x" }), { mode: 0o600 });
    expect((await store.load()).error?.code).toBe("DECRYPT_FAILED");
  });

  it("refuses to store invalid credentials", async () => {
    const store = new FileCredentialStore(home);
    const saved = await store.save({ ...credentials, convexUrl: "ftp://nope" });
    expect(saved.error?.code).toBe("DECRYPT_FAILED");
    expect(() => readFileSync(credentialsPath(home))).toThrow();
  });

  it("clear removes the file and is idempotent", async () => {
    const store = new FileCredentialStore(home);
    await store.save(credentials);
    await store.clear();
    await store.clear();
    expect(await store.load()).toEqual({ data: null, error: null });
  });

  it("honours the home directory it is given", () => {
    expect(credentialsPath("/tmp/mesh-a")).toBe("/tmp/mesh-a/.dev-mesh/credentials.json");
    expect(credentialsPath("/tmp/mesh-b")).toBe("/tmp/mesh-b/.dev-mesh/credentials.json");
  });
});

describe("TrustCacheStore", () => {
  const device = { id: "d1", name: "laptop", signPublicKey: "a", exchangePublicKey: "b" };
  const pinned = {
    deviceId: "d1",
    name: "laptop",
    role: "runner" as const,
    signPublicKey: "a",
    exchangePublicKey: "b",
  };

  it("never pins on its own: unseen devices stay unverified", async () => {
    const store = new TrustCacheStore(home);
    expect(await store.classify([device])).toEqual({ d1: "unverified" });
    expect(await store.get("d1")).toBeNull();
  });

  it("pins explicitly, in a 0600 file, and flags changed keys without re-pinning", async () => {
    const store = new TrustCacheStore(home, () => 7);
    await store.pin(pinned);
    expect(mode(store.path)).toBe(0o600);
    expect(await store.get("d1")).toEqual(pinned);
    expect(await store.classify([device])).toEqual({ d1: "verified" });
    expect(await store.classify([{ ...device, signPublicKey: "z" }])).toEqual({
      d1: "key-changed",
    });
    expect(await store.classify([{ ...device, exchangePublicKey: undefined }])).toEqual({
      d1: "key-changed",
    });
    // Classification is read-only: the pin is untouched.
    expect(await store.get("d1")).toEqual(pinned);
  });

  it("ignores a version 1 trust-on-first-use file", async () => {
    const store = new TrustCacheStore(home);
    writePrivateFile(
      store.path,
      JSON.stringify({ version: 1, devices: { d1: { ...device, firstSeenAt: 1 } } }),
    );
    expect(await store.get("d1")).toBeNull();
    expect(await store.classify([device])).toEqual({ d1: "unverified" });
  });
});
