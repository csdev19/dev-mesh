// @vitest-environment edge-runtime
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { MAX_CIPHERTEXT_LENGTH } from "../convex/lib/inboxRules";
import { newBackend, type Backend } from "./support/backend";
import {
  auth,
  createWorkspace,
  hex,
  pairDevice,
  sealedPayload,
  type Ctx,
} from "./support/fixtures";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

let t: Backend;
let owner: Ctx;
let runner: Ctx;
let guest: Ctx;

beforeEach(async () => {
  vi.useFakeTimers();
  t = newBackend();
  owner = await createWorkspace(t);
  runner = await pairDevice(t, owner, "runner", "r");
  guest = await pairDevice(t, owner, "guest", "g");
});

afterEach(() => {
  vi.useRealTimers();
});

async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms + 5);
  await t.finishInProgressScheduledFunctions();
}

async function send(who: Ctx, extra: Record<string, unknown> = {}, seed = "item") {
  return t.mutation(api.inboxItems.send, { ...auth(who), ...sealedPayload(seed), ...extra });
}

async function sendOk(who: Ctx, extra: Record<string, unknown> = {}, seed = "item") {
  const result = await send(who, extra, seed);
  if (result.error !== null) throw new Error(result.error.message);
  return result.data;
}

describe("inboxItems.send", () => {
  it("lets any role, a guest included, send an encrypted item", async () => {
    for (const who of [owner, runner, guest]) {
      const result = await send(who);
      expect(result.error).toBeNull();
      expect(result.data?.id).toEqual(expect.any(String));
    }
    const listed = await t.query(api.inboxItems.list, auth(owner));
    expect(listed.data?.items).toHaveLength(3);
  });

  it("stamps the caller as source and refuses a spoofed sourceDeviceId", async () => {
    const own = await sendOk(guest, { sourceDeviceId: guest.deviceId });
    const listed = await t.query(api.inboxItems.list, auth(owner));
    expect(listed.data?.items.find((i) => i.id === own.id)?.sourceDeviceId).toBe(guest.deviceId);

    const spoof = await send(guest, { sourceDeviceId: owner.deviceId });
    expect(spoof).toMatchObject({ data: null, error: { code: "INVALID_ARGUMENT" } });
  });

  it("rejects ciphertext over 128 KB and stores nothing", async () => {
    const tooBig = "A".repeat(MAX_CIPHERTEXT_LENGTH + 1);
    const result = await send(runner, { ciphertext: tooBig });
    expect(result).toMatchObject({ data: null, error: { code: "INVALID_ARGUMENT" } });
    expect((await t.query(api.inboxItems.list, auth(owner))).data?.items).toHaveLength(0);

    const exact = await send(runner, { ciphertext: "A".repeat(MAX_CIPHERTEXT_LENGTH) });
    expect(exact.error).toBeNull();
  });

  it("rejects malformed payloads", async () => {
    const bad: Record<string, unknown>[] = [
      { ciphertext: "" },
      { ciphertext: "not base64url!" },
      { nonce: "short" },
      { nonce: "bm9uY2Utbm9uY2U1=" },
      { keyVersion: 0 },
      { keyVersion: 2 },
      { itemId: "has space" },
      { projectTag: "" },
      { expiresAt: Date.now() - 1 },
      { expiresAt: Date.now() + 31 * DAY },
    ];
    for (const extra of bad) {
      const result = await send(runner, extra);
      expect(result.error?.code, JSON.stringify(extra)).toBe("INVALID_ARGUMENT");
    }
    expect((await t.query(api.inboxItems.list, auth(owner))).data?.items).toHaveLength(0);
  });

  it("is idempotent for a repeated itemId within a workspace", async () => {
    const first = await sendOk(runner, { itemId: "abc-123" }, "one");
    const again = await sendOk(runner, { itemId: "abc-123" }, "two");
    expect(again.id).toBe(first.id);
    expect((await t.query(api.inboxItems.list, auth(owner))).data?.items).toHaveLength(1);

    // The same key in another workspace is a different item.
    const other = await createWorkspace(t, "b");
    const foreign = await sendOk(other, { itemId: "abc-123" }, "three");
    expect(foreign.id).not.toBe(first.id);
  });

  it("rate limits a device and keeps the limit (no rollback)", async () => {
    let limited = 0;
    for (let i = 0; i < 32; i++) {
      const result = await send(guest, {}, `n${i}`);
      if (result.error?.code === "RATE_LIMITED") limited++;
    }
    expect(limited).toBeGreaterThanOrEqual(2);
    // Another device is unaffected.
    expect((await send(runner)).error).toBeNull();
  });
});

describe("authentication and revocation", () => {
  it("rejects unknown credentials everywhere", async () => {
    const stranger = { workspaceId: owner.workspaceId, tokenHash: hex("nobody") };
    const item = await sendOk(runner);
    const results = [
      await t.mutation(api.inboxItems.send, { ...stranger, ...sealedPayload() }),
      await t.query(api.inboxItems.list, stranger),
      await t.mutation(api.inboxItems.togglePin, { ...stranger, itemId: item.id }),
      await t.mutation(api.inboxItems.remove, { ...stranger, itemId: item.id }),
    ];
    for (const result of results) {
      expect(result).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });
    }
  });

  it("answers DEVICE_REVOKED to a revoked device on every inbox function", async () => {
    const item = await sendOk(runner);
    const revoked = await t.mutation(api.devices.revoke, {
      ...auth(owner),
      deviceId: runner.deviceId,
    });
    expect(revoked.error).toBeNull();

    const results = [
      await send(runner),
      await t.query(api.inboxItems.list, auth(runner)),
      await t.mutation(api.inboxItems.togglePin, { ...auth(runner), itemId: item.id }),
      await t.mutation(api.inboxItems.remove, { ...auth(runner), itemId: item.id }),
    ];
    for (const result of results) {
      expect(result).toMatchObject({ data: null, error: { code: "DEVICE_REVOKED" } });
    }
  });
});

describe("workspace isolation", () => {
  it("never exposes, pins or removes another workspace's items, with identical errors", async () => {
    const item = await sendOk(runner);
    const other = await createWorkspace(t, "b");
    const mine = await sendOk(other, {}, "mine");

    // Listing only ever shows the caller's own workspace.
    const theirs = await t.query(api.inboxItems.list, auth(other));
    expect(theirs.data?.items.map((i) => i.id)).toEqual([mine.id]);

    const missing = "k57d9z6gnzqnqk5y0w2q1xhx3d6x8y8y"; // well-formed but no such row
    const attempts = [item.id, missing, "garbage"];
    const pins = [];
    const removes = [];
    for (const itemId of attempts) {
      pins.push(await t.mutation(api.inboxItems.togglePin, { ...auth(other), itemId }));
      removes.push(await t.mutation(api.inboxItems.remove, { ...auth(other), itemId }));
    }
    for (const result of [...pins, ...removes]) {
      expect(result).toEqual({
        data: null,
        error: { code: "INVALID_ARGUMENT", message: "Unknown inbox item." },
      });
    }
    // Nothing changed for the real owner of the item.
    const intact = await t.query(api.inboxItems.list, auth(owner));
    expect(intact.data?.items).toHaveLength(1);
    expect(intact.data?.items[0]?.pinned).toBe(false);
  });

  it("rejects a workspace A token presented against workspace B", async () => {
    const other = await createWorkspace(t, "b");
    const result = await t.query(api.inboxItems.list, {
      workspaceId: other.workspaceId,
      tokenHash: owner.tokenHash,
    });
    expect(result).toMatchObject({ data: null, error: { code: "UNAUTHORIZED" } });
  });

  it("does not accept a cursor to read across workspaces", async () => {
    for (let i = 0; i < 3; i++) {
      await sendOk(runner, {}, `a${i}`);
      await advance(10);
    }
    const page = await t.query(api.inboxItems.list, { ...auth(owner), limit: 1 });
    expect(page.data?.nextCursor).toBeDefined();
    const other = await createWorkspace(t, "b");
    const stolen = await t.query(api.inboxItems.list, {
      ...auth(other),
      cursor: page.data?.nextCursor,
    });
    // Either rejected or empty; never workspace A's rows.
    expect(stolen.data?.items ?? []).toHaveLength(0);
  });
});

describe("inboxItems.list", () => {
  it("returns newest first, at most 50 per page, and pages through everything", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 53; i++) {
      ids.push((await sendOk(owner, {}, `i${i}`)).id);
      await vi.advanceTimersByTimeAsync((2 * MINUTE) / 30); // keep the rate-limit bucket refilling
    }
    const first = await t.query(api.inboxItems.list, { ...auth(guest), limit: 500 });
    expect(first.data?.items).toHaveLength(50);
    expect(first.data?.items.map((i) => i.id)).toEqual(ids.slice(3).reverse());
    expect(first.data?.nextCursor).toBeDefined();

    const second = await t.query(api.inboxItems.list, {
      ...auth(guest),
      limit: 50,
      cursor: first.data?.nextCursor,
    });
    expect(second.data?.items.map((i) => i.id)).toEqual(ids.slice(0, 3).reverse());
    expect(second.data?.nextCursor).toBeUndefined();
  });

  it("returns only ciphertext fields", async () => {
    await sendOk(runner);
    const item = (await t.query(api.inboxItems.list, auth(guest))).data?.items[0];
    expect(Object.keys(item ?? {}).sort()).toEqual(
      [
        "ciphertext",
        "createdAt",
        "hasSecretWarning",
        "id",
        "keyVersion",
        "kind",
        "nonce",
        "pinned",
        "sourceDeviceId",
      ].sort(),
    );
  });

  it("rejects an invalid limit or cursor", async () => {
    for (const limit of [0, -1, 1.5]) {
      const result = await t.query(api.inboxItems.list, { ...auth(owner), limit });
      expect(result.error?.code).toBe("INVALID_ARGUMENT");
    }
    const bad = await t.query(api.inboxItems.list, { ...auth(owner), cursor: "garbage" });
    expect(bad.error?.code).toBe("INVALID_ARGUMENT");
  });
});

describe("togglePin and remove permissions", () => {
  it("lets the owner and the sending device manage an item, nobody else", async () => {
    const item = await sendOk(runner);

    // Another non-owner device: refused.
    expect(
      await t.mutation(api.inboxItems.togglePin, { ...auth(guest), itemId: item.id }),
    ).toMatchObject({
      data: null,
      error: { code: "UNAUTHORIZED" },
    });
    expect(
      await t.mutation(api.inboxItems.remove, { ...auth(guest), itemId: item.id }),
    ).toMatchObject({
      data: null,
      error: { code: "UNAUTHORIZED" },
    });

    // The sender pins and unpins.
    expect(
      (await t.mutation(api.inboxItems.togglePin, { ...auth(runner), itemId: item.id })).data,
    ).toEqual({
      pinned: true,
    });
    // The owner (not the sender) toggles it back.
    expect(
      (await t.mutation(api.inboxItems.togglePin, { ...auth(owner), itemId: item.id })).data,
    ).toEqual({
      pinned: false,
    });

    // A guest can remove what it sent itself.
    const own = await sendOk(guest, {}, "own");
    expect(
      (await t.mutation(api.inboxItems.remove, { ...auth(guest), itemId: own.id })).error,
    ).toBeNull();
    // The owner can remove anyone's item, pinned or not.
    await t.mutation(api.inboxItems.togglePin, { ...auth(runner), itemId: item.id });
    expect(
      (await t.mutation(api.inboxItems.remove, { ...auth(owner), itemId: item.id })).error,
    ).toBeNull();
    expect((await t.query(api.inboxItems.list, auth(owner))).data?.items).toHaveLength(0);
  });
});

describe("expiry", () => {
  it("deletes an unpinned item at expiresAt and preserves a pinned one", async () => {
    const expiresAt = Date.now() + 2 * MINUTE;
    const loose = await sendOk(runner, { expiresAt }, "loose");
    const kept = await sendOk(runner, { expiresAt }, "kept");
    expect(loose.expiresAt).toBe(expiresAt);
    await t.mutation(api.inboxItems.togglePin, { ...auth(runner), itemId: kept.id });

    await advance(MINUTE);
    expect((await t.query(api.inboxItems.list, auth(owner))).data?.items).toHaveLength(2);

    await advance(MINUTE + 1000);
    const left = (await t.query(api.inboxItems.list, auth(owner))).data?.items ?? [];
    expect(left.map((i) => i.id)).toEqual([kept.id]);
  });

  it("re-arms the expiry when a pinned item is unpinned", async () => {
    const item = await sendOk(runner, { expiresAt: Date.now() + MINUTE });
    await t.mutation(api.inboxItems.togglePin, { ...auth(runner), itemId: item.id });
    await advance(2 * MINUTE);
    expect((await t.query(api.inboxItems.list, auth(owner))).data?.items).toHaveLength(1);

    await t.mutation(api.inboxItems.togglePin, { ...auth(runner), itemId: item.id });
    await advance(10);
    expect((await t.query(api.inboxItems.list, auth(owner))).data?.items).toHaveLength(0);
  });

  it("deleteIfExpired never deletes a pinned, non-expiring or not-yet-due item", async () => {
    const pinned = await sendOk(runner, { expiresAt: Date.now() + MINUTE }, "p");
    const plain = await sendOk(runner, {}, "q");
    const later = await sendOk(runner, { expiresAt: Date.now() + DAY }, "l");
    await t.mutation(api.inboxItems.togglePin, { ...auth(runner), itemId: pinned.id });
    await advance(2 * MINUTE);
    const { internal } = await import("../convex/_generated/api");
    for (const id of [pinned.id, plain.id, later.id]) {
      await t.mutation(internal.inboxItems.deleteIfExpired, { itemId: id as never });
    }
    expect((await t.query(api.inboxItems.list, auth(owner))).data?.items).toHaveLength(3);
  });
});

describe("storage", () => {
  it("keeps no plaintext column in the inboxItems table", async () => {
    await sendOk(runner, { projectTag: "dev-mesh", hasSecretWarning: true });
    const rows = await t.run(async (ctx) => ctx.db.query("inboxItems").collect());
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
      [
        "_creationTime",
        "_id",
        "ciphertext",
        "ciphertextSize",
        "createdAt",
        "hasSecretWarning",
        "keyVersion",
        "kind",
        "nonce",
        "pinned",
        "projectTag",
        "sourceDeviceId",
        "workspaceId",
      ].sort(),
    );
    expect(rows[0]?.ciphertextSize).toBe(rows[0]?.ciphertext.length);
  });
});
