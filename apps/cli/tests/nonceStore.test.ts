import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InflightStore, RUNNER_STATE_FILE_NAME } from "../src/runner/inflight";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "dev-mesh-nonces-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const TTL = 10 * 60_000;

describe("persisted run nonces", () => {
  it("remembers a nonce across a restart even when the clock went backwards", async () => {
    const first = await InflightStore.open(home, 1_000_000);
    expect(first.nonceCache().add("nonce-a", 1_000_000)).toBe("added");

    // Restart with a clock that stepped back: the in-memory start guard would let it through.
    const second = await InflightStore.open(home, 500_000);
    const cache = second.nonceCache();
    expect(cache.has("nonce-a", 500_000)).toBe(true);
    expect(cache.add("nonce-a", 500_000)).toBe("duplicate");
    expect(cache.add("nonce-b", 500_000)).toBe("added");
  });

  it("keeps a nonce for the whole run validity and drops it afterwards", async () => {
    const first = await InflightStore.open(home, 0);
    first.nonceCache().add("nonce-a", 0);

    const within = await InflightStore.open(home, TTL - 1);
    expect(within.nonceCache().has("nonce-a", TTL - 1)).toBe(true);

    const after = await InflightStore.open(home, TTL + 1);
    expect(after.nonceCache().has("nonce-a", TTL + 1)).toBe(false);
    expect(after.nonceCache().add("nonce-a", TTL + 1)).toBe("added");
  });

  it("is bounded and fails closed instead of evicting a live nonce", async () => {
    const store = await InflightStore.open(home, 0);
    const cache = store.nonceCache({ maxEntries: 3 });
    expect(cache.add("n1", 0)).toBe("added");
    expect(cache.add("n2", 0)).toBe("added");
    expect(cache.add("n3", 0)).toBe("added");
    expect(cache.add("n4", 0)).toBe("full");
    expect(cache.has("n1", 0)).toBe(true);
    // Expired entries free their slots.
    expect(cache.add("n4", TTL + 1)).toBe("added");

    const reloaded = await InflightStore.open(home, TTL + 1);
    expect(reloaded.nonceCache({ maxEntries: 3 }).has("n1", TTL + 1)).toBe(false);
    expect(reloaded.nonceCache({ maxEntries: 3 }).has("n4", TTL + 1)).toBe(true);
  });

  it("shares the state file with in-flight records without losing either", async () => {
    const store = await InflightStore.open(home, 0);
    store.put({ runId: "run-1", startedAt: 1, deadlineAt: 2 });
    store.nonceCache().add("nonce-a", 0);
    store.remove("run-1");

    const file = join(home, ".dev-mesh", RUNNER_STATE_FILE_NAME);
    const raw = JSON.parse(readFileSync(file, "utf8")) as { runs: object; nonces: object };
    expect(Object.keys(raw.runs)).toEqual([]);
    expect(Object.keys(raw.nonces)).toEqual(["nonce-a"]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("loads a state file written before nonces existed, and ignores junk entries", async () => {
    const store = await InflightStore.open(home, 0);
    store.put({ runId: "run-1", startedAt: 1, deadlineAt: 2 });
    const file = join(home, ".dev-mesh", RUNNER_STATE_FILE_NAME);
    const legacy = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    delete legacy["nonces"];
    legacy["nonces"] = { bad: "not-a-number", worse: null };
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, JSON.stringify(legacy), { mode: 0o600 });

    const reopened = await InflightStore.open(home, 0);
    expect(reopened.all().map((record) => record.runId)).toEqual(["run-1"]);
    expect(reopened.nonceCache().has("bad", 0)).toBe(false);
  });
});

describe("persisted nonce cache writes", () => {
  const stateFile = () => join(home, ".dev-mesh", RUNNER_STATE_FILE_NAME);

  it("rewrites the file only when a nonce is added, never for a rejected attempt", async () => {
    const store = await InflightStore.open(home, 0);
    const cache = store.nonceCache({ maxEntries: 2 });
    expect(cache.add("n1", 0)).toBe("added");
    expect(cache.add("n2", 0)).toBe("added");
    const written = readFileSync(stateFile(), "utf8");
    const before = statSync(stateFile()).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 15));
    // Replays and a full cache fail closed without touching the disk.
    for (let i = 0; i < 50; i += 1) {
      expect(cache.add("n1", 1)).toBe("duplicate");
      expect(cache.add(`flood-${String(i)}`, 1)).toBe("full");
    }
    expect(readFileSync(stateFile(), "utf8")).toBe(written);
    expect(statSync(stateFile()).mtimeMs).toBe(before);
  });

  it("prunes expired entries eagerly, so they free their slot without a write", async () => {
    const store = await InflightStore.open(home, 0);
    const cache = store.nonceCache({ maxEntries: 2 });
    cache.add("n1", 0);
    cache.add("n2", 0);
    expect(cache.add("n3", TTL - 1)).toBe("full");
    // `has` alone drops the dead entries.
    expect(cache.has("n1", TTL + 1)).toBe(false);
    expect(cache.add("n3", TTL + 1)).toBe("added");
    const persisted = JSON.parse(readFileSync(stateFile(), "utf8")) as { nonces: object };
    expect(Object.keys(persisted.nonces)).toEqual(["n3"]);
  });

  it("leaves no temp file behind: the file is replaced atomically", async () => {
    const store = await InflightStore.open(home, 0);
    const cache = store.nonceCache();
    for (let i = 0; i < 5; i += 1) cache.add(`n${String(i)}`, 0);
    expect(readdirSync(join(home, ".dev-mesh"))).toEqual([RUNNER_STATE_FILE_NAME]);
  });
});
