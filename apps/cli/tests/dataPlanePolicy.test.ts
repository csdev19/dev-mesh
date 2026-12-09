import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_DATA_PLANE_POLICY,
  DataPlanePolicySchema,
  globMatches,
  isSessionAllowed,
} from "../src/dataPlane/policy";
import { PolicyStore } from "../src/storage/policy";

describe("dataPlane policy schema", () => {
  it("is closed by default", () => {
    expect(DEFAULT_DATA_PLANE_POLICY).toMatchObject({
      enabled: false,
      allowPty: false,
      allowedSessions: [],
      transport: "auto",
      maxAttachedClients: 2,
    });
    expect(isSessionAllowed(DEFAULT_DATA_PLANE_POLICY, "anything")).toBe(false);
  });

  it("needs enabled, allowPty and a matching glob", () => {
    const open = {
      ...DEFAULT_DATA_PLANE_POLICY,
      enabled: true,
      allowPty: true,
      allowedSessions: ["dev-*", "x?"],
    };
    expect(isSessionAllowed(open, "dev-main")).toBe(true);
    expect(isSessionAllowed(open, "xy")).toBe(true);
    expect(isSessionAllowed(open, "xyz")).toBe(false);
    expect(isSessionAllowed(open, "prod")).toBe(false);
    expect(isSessionAllowed({ ...open, enabled: false }, "dev-main")).toBe(false);
    expect(isSessionAllowed({ ...open, allowPty: false }, "dev-main")).toBe(false);
    expect(isSessionAllowed({ ...open, allowedSessions: [] }, "dev-main")).toBe(false);
  });

  it("matches globs without regex surprises", () => {
    expect(globMatches("*", "anything")).toBe(true);
    expect(globMatches("a*b*c", "aXXbYYc")).toBe(true);
    expect(globMatches("a*b*c", "aXXbYY")).toBe(false);
    expect(globMatches("a.c", "abc")).toBe(false);
    expect(globMatches("a.c", "a.c")).toBe(true);
    expect(globMatches("?", "")).toBe(false);
    // Pathological pattern stays fast.
    expect(globMatches("*a*a*a*a*a*a*a*a*a*b", "a".repeat(60))).toBe(false);
  });

  it("rejects hostile values", () => {
    const parse = (value: unknown) => DataPlanePolicySchema.safeParse(value).success;
    expect(parse({})).toBe(true);
    expect(parse({ allowedSessions: ["has space"] })).toBe(false);
    expect(parse({ allowedSessions: ["a/b"] })).toBe(false);
    expect(parse({ allowedSessions: Array.from({ length: 65 }, () => "a") })).toBe(false);
    expect(parse({ maxAttachedClients: 0 })).toBe(false);
    expect(parse({ maxAttachedClients: 17 })).toBe(false);
    expect(parse({ bridgePort: 80 })).toBe(false);
    expect(parse({ transport: "funnel" })).toBe(false);
    expect(parse({ relayUrl: "ftp://x" })).toBe(false);
    expect(parse({ relayUrl: "https://user:pw@relay.example" })).toBe(false);
    expect(parse({ relayUrl: "https://relay.example/?x=1" })).toBe(false);
    expect(parse({ relayUrl: "wss://relay.example" })).toBe(true);
  });

  it("is strict: an unknown key invalidates the whole section", () => {
    const parse = (value: unknown) => DataPlanePolicySchema.safeParse(value).success;
    expect(parse({ enabled: true, allowPty: true })).toBe(true);
    // A typo of `allowedSessions` must not silently become "no restriction was set".
    expect(parse({ enabled: true, allowPty: true, allowedSession: ["dev-*"] })).toBe(false);
    expect(parse({ somethingNew: 1 })).toBe(false);
  });
});

describe("PolicyStore and the dataPlane section", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function home(): string {
    const dir = mkdtempSync(join(tmpdir(), "dev-mesh-policy-"));
    dirs.push(dir);
    mkdirSync(join(dir, ".dev-mesh"), { recursive: true, mode: 0o700 });
    return dir;
  }
  const file = (dir: string) => join(dir, ".dev-mesh", "policy.json");

  it("loads a closed policy when the file is missing", async () => {
    const loaded = await new PolicyStore(home()).loadDataPlane();
    expect(loaded.policy).toEqual(DEFAULT_DATA_PLANE_POLICY);
    expect(loaded.problem).toBeUndefined();
  });

  it("fails closed, with a reason, when the section is invalid", async () => {
    const dir = home();
    writeFileSync(
      file(dir),
      JSON.stringify({ dataPlane: { enabled: true, allowPty: true, allowedSessions: ["a b"] } }),
      { mode: 0o600 },
    );
    const loaded = await new PolicyStore(dir).loadDataPlane();
    expect(loaded.policy.enabled).toBe(false);
    expect(loaded.problem).toBeTruthy();
    writeFileSync(file(dir), "{ not json", { mode: 0o600 });
    const broken = await new PolicyStore(dir).loadDataPlane();
    expect(broken.policy.enabled).toBe(false);
    expect(broken.problem).toBeTruthy();
  });

  it("disables the whole data plane on an unknown key, and names the key", async () => {
    const dir = home();
    writeFileSync(
      file(dir),
      JSON.stringify({
        dataPlane: { enabled: true, allowPty: true, allowedSessions: ["a-*"], allowedSesions: [] },
      }),
      { mode: 0o600 },
    );
    const loaded = await new PolicyStore(dir).loadDataPlane();
    expect(loaded.policy).toEqual(DEFAULT_DATA_PLANE_POLICY);
    expect(loaded.policy.enabled).toBe(false);
    expect(loaded.problem).toContain('unknown key "allowedSesions"');
  });

  it("reads a valid section", async () => {
    const dir = home();
    writeFileSync(
      file(dir),
      JSON.stringify({
        dataPlane: {
          enabled: true,
          allowPty: true,
          allowedSessions: ["dev-*"],
          maxAttachedClients: 3,
        },
      }),
      { mode: 0o600 },
    );
    const loaded = await new PolicyStore(dir).loadDataPlane();
    expect(loaded.policy).toMatchObject({ enabled: true, allowPty: true, maxAttachedClients: 3 });
    expect(loaded.problem).toBeUndefined();
  });

  it("keeps even a section it cannot use, byte for byte, when `actions policy` saves", async () => {
    const dir = home();
    const store = new PolicyStore(dir);
    const section = { enabled: true, allowPty: true, futureKnob: { a: 1 } };
    writeFileSync(file(dir), JSON.stringify({ dataPlane: section }), { mode: 0o600 });
    await store.save({ ...(await store.load()).policy, maxConcurrentRuns: 2 });
    const raw = JSON.parse(readFileSync(file(dir), "utf8")) as Record<string, unknown>;
    expect(raw.dataPlane).toEqual(section);
    expect((await store.loadDataPlane()).policy.enabled).toBe(false);
  });

  it("keeps the dataPlane section when `actions policy` saves the rest", async () => {
    const dir = home();
    const store = new PolicyStore(dir);
    writeFileSync(
      file(dir),
      JSON.stringify({ dataPlane: { enabled: true, allowPty: true, allowedSessions: ["keep-*"] } }),
      { mode: 0o600 },
    );
    const current = await store.load();
    await store.save({ ...current.policy, maxConcurrentRuns: 3 });
    const raw = JSON.parse(readFileSync(file(dir), "utf8")) as Record<string, unknown>;
    expect(raw.dataPlane).toMatchObject({ allowedSessions: ["keep-*"] });
    expect(statSync(file(dir)).mode & 0o777).toBe(0o600);
    expect((await store.loadDataPlane()).policy.allowedSessions).toEqual(["keep-*"]);
  });
});
