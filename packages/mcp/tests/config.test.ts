import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { credentialsPath, loadCredentials, policyPath, resolveHome } from "../src/credentials";
import { loadPolicy, runDisabledReason, sendDisabledReason } from "../src/policy";
import { makeCredentials } from "./support/fixtures";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dev-mesh-mcp-"));
  mkdirSync(join(home, ".dev-mesh"), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function write(path: string, contents: string, mode: number) {
  writeFileSync(path, contents);
  chmodSync(path, mode);
}

describe("resolveHome", () => {
  it("prefers DEV_MESH_HOME, then HOME", () => {
    expect(resolveHome({ DEV_MESH_HOME: "/a", HOME: "/b" })).toBe("/a");
    expect(resolveHome({ HOME: "/b" })).toBe("/b");
    expect(resolveHome({ DEV_MESH_HOME: "", HOME: "/b" })).toBe("/b");
  });
});

describe("loadCredentials", () => {
  it("loads valid 0600 credentials", async () => {
    const credentials = await makeCredentials("owner");
    write(credentialsPath(home), JSON.stringify(credentials), 0o600);
    const loaded = loadCredentials(home);
    expect(loaded.ok && loaded.credentials.deviceId).toBe("dev-self");
  });

  it("reports a missing file with a pairing hint", () => {
    const loaded = loadCredentials(home);
    expect(loaded).toMatchObject({ ok: false });
    expect(!loaded.ok && loaded.message).toMatch(/Pair this machine/);
  });

  it("refuses a file other users can read, without echoing its contents", async () => {
    const credentials = await makeCredentials("owner");
    write(credentialsPath(home), JSON.stringify(credentials), 0o644);
    const loaded = loadCredentials(home);
    expect(loaded.ok).toBe(false);
    expect(JSON.stringify(loaded)).not.toContain(credentials.workspaceKey);
    expect(!loaded.ok && loaded.message).toMatch(/chmod 600/);
  });

  it("rejects malformed JSON and invalid shapes, and an insecure Convex URL", async () => {
    write(credentialsPath(home), "{nope", 0o600);
    expect(loadCredentials(home).ok).toBe(false);
    const credentials = await makeCredentials("owner", { convexUrl: "http://evil.example.com" });
    write(credentialsPath(home), JSON.stringify(credentials), 0o600);
    expect(loadCredentials(home).ok).toBe(false);
  });
});

describe("loadPolicy (fail closed)", () => {
  it("is absent when there is no file, and then sending and running are disabled", () => {
    const state = loadPolicy(home);
    expect(state.status).toBe("absent");
    expect(sendDisabledReason(state)).toMatch(/disabled/);
    expect(runDisabledReason(state)).toMatch(/disabled/);
  });

  it("loads an explicit policy", () => {
    write(policyPath(home), JSON.stringify({ allowedSlugs: ["a"], allowedDevices: ["b"] }), 0o600);
    const state = loadPolicy(home);
    expect(state).toMatchObject({
      status: "loaded",
      policy: {
        allowedSlugs: ["a"],
        allowedDevices: ["b"],
        readOnly: false,
        allowInboxSend: false,
        allowRunAction: false,
      },
    });
    // Allowlists alone enable nothing: the allow flags default to false.
    expect(runDisabledReason(state)).toMatch(/allowRunAction/);
    expect(sendDisabledReason(state)).toMatch(/allowInboxSend/);
  });

  it("enables each write tool only by its own flag, and readOnly overrides both", () => {
    write(policyPath(home), JSON.stringify({ allowRunAction: true }), 0o600);
    expect(runDisabledReason(loadPolicy(home))).toBeNull();
    expect(sendDisabledReason(loadPolicy(home))).not.toBeNull();
    write(
      policyPath(home),
      JSON.stringify({ allowRunAction: true, allowInboxSend: true, readOnly: true }),
      0o600,
    );
    expect(runDisabledReason(loadPolicy(home))).toMatch(/read-only/);
    expect(sendDisabledReason(loadPolicy(home))).toMatch(/read-only/);
  });

  it("disables running when the policy says readOnly", () => {
    write(policyPath(home), JSON.stringify({ readOnly: true }), 0o600);
    expect(runDisabledReason(loadPolicy(home))).toMatch(/read-only/);
  });

  it.each([
    ["malformed JSON", "{oops"],
    ["an unknown key (typo)", JSON.stringify({ allowedSlug: ["a"] })],
    ["a wrong type", JSON.stringify({ allowedSlugs: "a" })],
  ])("treats %s as invalid, which disables running", (_label, body) => {
    write(policyPath(home), body, 0o600);
    const state = loadPolicy(home);
    expect(state.status).toBe("invalid");
    expect(runDisabledReason(state)).not.toBeNull();
  });

  it("refuses a policy file that other users can write", () => {
    write(policyPath(home), "{}", 0o666);
    chmodSync(policyPath(home), 0o666);
    expect(loadPolicy(home).status).toBe("invalid");
  });
});
