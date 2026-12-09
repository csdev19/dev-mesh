import { beforeEach, describe, expect, it } from "vitest";
import {
  buildRecordAad,
  decryptPayloadText,
  generateWorkspaceKey,
  encryptPayload,
} from "@dev-mesh/crypto";
import type { DeviceRole, LocalCredentials } from "@dev-mesh/domain/schemas";
import {
  DEFAULT_INBOX_TTL_MS,
  SECRET_INBOX_TTL_MS,
  TELEMETRY_MAX_INTERVAL_MS,
  inboxItemAad,
  isSecretConfirmationRequired,
  listInboxItems,
  removeInboxItem,
  reportTelemetry,
  sendInboxItem,
  shouldSendTelemetry,
  toggleInboxItemPin,
} from "../useCases";
import { FakeInboxPlane } from "./mocks/fakeInbox";

const WORKSPACE_ID = "ws1";
const SECRET_TEXT = `OPENAI_API_KEY=sk-${"proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD"}`;

let counter = 0;
function makeCredentials(
  role: DeviceRole,
  overrides: Partial<LocalCredentials> = {},
): LocalCredentials {
  counter += 1;
  return {
    convexUrl: "https://example-123.convex.cloud",
    workspaceId: WORKSPACE_ID,
    deviceId: `dev${counter}`,
    role,
    deviceName: `device-${counter}`,
    deviceToken: `token${counter}${"x".repeat(20)}`,
    signPublicKey: "pub",
    signPrivateKey: "priv",
    workspaceKey: sharedKey,
    keyVersion: 1,
    ...overrides,
  };
}

let sharedKey = generateWorkspaceKey();
let plane: FakeInboxPlane;
let owner: LocalCredentials;
let guest: LocalCredentials;
let runner: LocalCredentials;

beforeEach(async () => {
  sharedKey = generateWorkspaceKey();
  plane = new FakeInboxPlane();
  owner = makeCredentials("owner");
  guest = makeCredentials("guest");
  runner = makeCredentials("runner");
  for (const device of [owner, guest, runner]) await plane.register(device);
});

describe("sendInboxItem", () => {
  it("classifies a localhost URL with port, path and the source host in the payload", async () => {
    const sent = await sendInboxItem(
      { inbox: plane, now: () => plane.now },
      { credentials: owner, text: "http://localhost:5173/checkout", sourceHost: "goodspeed" },
    );
    expect(sent.error).toBeNull();
    expect(sent.data).toMatchObject({
      kind: "localhost_url",
      port: 5173,
      path: "/checkout",
      hasSecret: false,
      ttlMs: DEFAULT_INBOX_TTL_MS,
      expiresAt: plane.now + DEFAULT_INBOX_TTL_MS,
    });
    const listed = await listInboxItems({ inbox: plane }, { credentials: owner });
    expect(listed.data?.items[0]).toMatchObject({
      readable: true,
      kind: "localhost_url",
      sourceDeviceId: owner.deviceId,
      payload: { text: "http://localhost:5173/checkout", sourceHost: "goodspeed" },
    });
  });

  it("blocks a secret until confirmed, naming the kinds but never the value", async () => {
    const blocked = await sendInboxItem(
      { inbox: plane },
      { credentials: owner, text: SECRET_TEXT },
    );
    expect(blocked.data).toBeNull();
    expect(blocked.error?.code).toBe("SECRET_CONFIRMATION_REQUIRED");
    if (!blocked.error || !isSecretConfirmationRequired(blocked.error)) throw new Error("expected");
    expect(blocked.error.matches).toEqual(expect.arrayContaining(["openai_key"]));
    expect(JSON.stringify(blocked.error)).not.toContain("abcdefghijklmnop");
    expect(plane.calls).toHaveLength(0);
    expect(plane.items).toHaveLength(0);
  });

  it("blocks a multi-line env block", async () => {
    const blocked = await sendInboxItem(
      { inbox: plane },
      { credentials: owner, text: "NODE_ENV=production\nDB_PASSWORD=correcthorsebattery" },
    );
    expect(blocked.error?.code).toBe("SECRET_CONFIRMATION_REQUIRED");
    expect(plane.items).toHaveLength(0);
  });

  it("defaults a confirmed secret to a 2-minute TTL and honors an explicit TTL", async () => {
    const secret = await sendInboxItem(
      { inbox: plane, now: () => plane.now },
      { credentials: owner, text: SECRET_TEXT, confirmed: true },
    );
    expect(secret.data).toMatchObject({ hasSecret: true, ttlMs: 2 * 60_000 });
    expect(SECRET_INBOX_TTL_MS).toBe(120_000);
    expect(plane.items[0]?.expiresAt).toBe(plane.now + 120_000);

    const explicit = await sendInboxItem(
      { inbox: plane, now: () => plane.now },
      { credentials: owner, text: SECRET_TEXT, confirmed: true, ttlMs: 10_000 },
    );
    expect(explicit.data?.ttlMs).toBe(10_000);

    const plain = await sendInboxItem(
      { inbox: plane, now: () => plane.now },
      { credentials: owner, text: "remember the milk" },
    );
    expect(plain.data?.ttlMs).toBe(7 * 24 * 60 * 60_000);
  });

  it("rejects empty text, bad TTL and oversized payloads without calling the port", async () => {
    const send = (extra: object) =>
      sendInboxItem({ inbox: plane }, { credentials: owner, text: "hello", ...extra });
    expect((await send({ text: "" })).error?.code).toBe("INVALID_INPUT");
    expect((await send({ ttlMs: 0 })).error?.code).toBe("INVALID_INPUT");
    expect((await send({ ttlMs: Number.NaN })).error?.code).toBe("INVALID_INPUT");
    expect((await send({ text: "a".repeat(100_000) })).error?.code).toBe("INVALID_INPUT");
    expect(plane.calls).toHaveLength(0);
  });

  it("sends only ciphertext, nonce and kind: the backend never sees the plaintext", async () => {
    const text = "kubectl rollout restart deploy/api-gateway";
    await sendInboxItem(
      { inbox: plane },
      {
        credentials: owner,
        text,
        repo: "acme/api",
        branch: "feat/zzz",
        cwd: "/srv/api",
        title: "restart",
      },
    );
    const seen = plane.transcript();
    for (const leaked of [text, "acme/api", "feat/zzz", "/srv/api", "restart deploy", sharedKey]) {
      expect(seen).not.toContain(leaked);
    }
    expect(plane.items[0]).toMatchObject({ kind: "command", keyVersion: 1 });
    expect(Object.keys(plane.items[0] ?? {}).sort()).toEqual(
      [
        "ciphertext",
        "createdAt",
        "expiresAt",
        "id",
        "keyVersion",
        "kind",
        "nonce",
        "pinned",
        "sourceDeviceId",
      ].sort(),
    );
  });

  it("uses the AAD workspaceId:inboxItem:keyVersion", async () => {
    expect(inboxItemAad("ws1", 3)).toBe("ws1:inboxItem:3");
    await sendInboxItem({ inbox: plane }, { credentials: owner, text: "hello there" });
    const item = plane.items[0];
    if (!item) throw new Error("expected item");
    const good = await decryptPayloadText(
      sharedKey,
      item.ciphertext,
      item.nonce,
      "ws1:inboxItem:1",
    );
    expect(good.error).toBeNull();
    for (const aad of ["ws1:inboxItem:2", "ws2:inboxItem:1", "ws1:other:1"]) {
      expect(
        (await decryptPayloadText(sharedKey, item.ciphertext, item.nonce, aad)).error,
      ).not.toBeNull();
    }
  });

  it("lets a guest send but reports a revoked device as DEVICE_REVOKED", async () => {
    expect(
      (await sendInboxItem({ inbox: plane }, { credentials: guest, text: "from the web" })).error,
    ).toBeNull();
    await plane.revoke(guest);
    const refused = await sendInboxItem({ inbox: plane }, { credentials: guest, text: "again" });
    expect(refused.error?.code).toBe("DEVICE_REVOKED");
  });

  it("is idempotent for a retried itemId at the port boundary", async () => {
    const sent = await sendInboxItem(
      { inbox: plane },
      { credentials: owner, text: "hi", itemId: "fixed" },
    );
    expect(sent.data?.id).toBe("fixed");
  });
});

describe("listInboxItems", () => {
  it("round-trips across devices sharing the workspace key, newest first", async () => {
    await sendInboxItem({ inbox: plane }, { credentials: owner, text: "first note" });
    plane.now += 1;
    await sendInboxItem(
      { inbox: plane },
      { credentials: guest, text: "second note", repo: "acme/web", branch: "main" },
    );
    const listed = await listInboxItems({ inbox: plane }, { credentials: runner });
    expect(listed.error).toBeNull();
    expect(listed.data?.items.map((i) => (i.readable ? i.payload.text : null))).toEqual([
      "second note",
      "first note",
    ]);
    expect(listed.data?.items[0]).toMatchObject({
      readable: true,
      payload: { repo: "acme/web", branch: "main" },
    });
  });

  it("flags items under a rotated or unknown keyVersion instead of failing the list", async () => {
    const oldKey = sharedKey;
    await sendInboxItem({ inbox: plane }, { credentials: owner, text: "written under v1" });
    const rotated = makeCredentials("owner", {
      workspaceKey: generateWorkspaceKey(),
      keyVersion: 2,
    });
    await plane.register(rotated);
    await sendInboxItem({ inbox: plane }, { credentials: rotated, text: "written under v2" });

    const withoutOld = await listInboxItems({ inbox: plane }, { credentials: rotated });
    const [v2, v1] = withoutOld.data?.items ?? [];
    expect(v2).toMatchObject({ readable: true, payload: { text: "written under v2" } });
    expect(v1).toMatchObject({ readable: false, reason: "unknown_key_version", keyVersion: 1 });
    expect(JSON.stringify(v1)).not.toContain("written under v1");

    const withOld = await listInboxItems(
      { inbox: plane },
      { credentials: rotated, workspaceKeys: { 1: oldKey } },
    );
    expect(withOld.data?.items[1]).toMatchObject({
      readable: true,
      payload: { text: "written under v1" },
    });
  });

  it("flags a tampered ciphertext and a wrong-AAD item as decrypt_failed", async () => {
    await sendInboxItem({ inbox: plane }, { credentials: owner, text: "genuine" });
    const genuine = plane.items[0];
    if (!genuine) throw new Error("expected item");
    const forged = await encryptPayload(
      sharedKey,
      JSON.stringify({ text: "forged" }),
      buildRecordAad({ workspaceId: WORKSPACE_ID, recordType: "inboxItem", recordId: "x" }),
    );
    plane.items.push({ ...genuine, id: "forged", ...forged });
    const flipped = genuine.ciphertext.startsWith("A") ? "B" : "A";
    plane.items.push({
      ...genuine,
      id: "tampered",
      ciphertext: flipped + genuine.ciphertext.slice(1),
    });

    const listed = await listInboxItems({ inbox: plane }, { credentials: owner });
    const byId = new Map(listed.data?.items.map((item) => [item.id, item]));
    expect(byId.get("forged")).toMatchObject({ readable: false, reason: "decrypt_failed" });
    expect(byId.get("tampered")).toMatchObject({ readable: false, reason: "decrypt_failed" });
    expect(byId.get(genuine.id)).toMatchObject({ readable: true });
  });

  it("flags an authentic ciphertext whose body is not an inbox payload", async () => {
    const blob = await encryptPayload(
      sharedKey,
      JSON.stringify({ nope: 1 }),
      inboxItemAad(WORKSPACE_ID, 1),
    );
    plane.items.push({
      id: "odd",
      ...blob,
      keyVersion: 1,
      kind: "note",
      pinned: false,
      createdAt: 1,
    });
    const listed = await listInboxItems({ inbox: plane }, { credentials: owner });
    expect(listed.data?.items[0]).toMatchObject({ readable: false, reason: "invalid_payload" });
  });

  it("paginates with the cursor and clamps the limit", async () => {
    for (let i = 0; i < 3; i += 1) {
      await sendInboxItem({ inbox: plane }, { credentials: owner, text: `note ${i}` });
    }
    const first = await listInboxItems({ inbox: plane }, { credentials: owner, limit: 2 });
    expect(first.data?.items).toHaveLength(2);
    expect(first.data?.nextCursor).toBeDefined();
    const second = await listInboxItems(
      { inbox: plane },
      { credentials: owner, limit: 2, cursor: first.data?.nextCursor as string },
    );
    expect(second.data?.items).toHaveLength(1);
    expect(second.data?.nextCursor).toBeUndefined();
    await listInboxItems({ inbox: plane }, { credentials: owner, limit: 9_999 });
    expect(plane.calls.at(-1)?.args).toContain('"limit":50');
  });

  it("propagates port errors", async () => {
    const stranger = makeCredentials("owner");
    const listed = await listInboxItems({ inbox: plane }, { credentials: stranger });
    expect(listed.error?.code).toBe("UNAUTHORIZED");
  });
});

describe("pin, remove and expiry", () => {
  it("keeps a pinned item through the expiry sweep and deletes the unpinned one", async () => {
    const send = (text: string) =>
      sendInboxItem(
        { inbox: plane, now: () => plane.now },
        { credentials: owner, text, ttlMs: 60_000 },
      );
    const pinned = await send("keep me");
    await send("drop me");
    expect(
      (
        await toggleInboxItemPin(
          { inbox: plane },
          { credentials: owner, itemId: pinned.data?.id ?? "" },
        )
      ).error,
    ).toBeNull();
    plane.now += 61_000;
    plane.sweep();
    const listed = await listInboxItems({ inbox: plane }, { credentials: owner });
    expect(listed.data?.items.map((i) => i.readable && i.payload.text)).toEqual(["keep me"]);
    expect(listed.data?.items[0]?.pinned).toBe(true);
  });

  it("lets the source device or an owner remove, but not another guest", async () => {
    const mine = await sendInboxItem({ inbox: plane }, { credentials: guest, text: "guest note" });
    const otherGuest = makeCredentials("guest");
    await plane.register(otherGuest);
    const id = mine.data?.id ?? "";
    expect(
      (await removeInboxItem({ inbox: plane }, { credentials: otherGuest, itemId: id })).error
        ?.code,
    ).toBe("UNAUTHORIZED");
    expect(
      (await removeInboxItem({ inbox: plane }, { credentials: guest, itemId: id })).error,
    ).toBeNull();
    expect(plane.items).toHaveLength(0);

    const again = await sendInboxItem({ inbox: plane }, { credentials: guest, text: "another" });
    expect(
      (
        await removeInboxItem(
          { inbox: plane },
          { credentials: owner, itemId: again.data?.id ?? "" },
        )
      ).error,
    ).toBeNull();
    expect(
      (await removeInboxItem({ inbox: plane }, { credentials: owner, itemId: "" })).error?.code,
    ).toBe("INVALID_INPUT");
  });
});

describe("shouldSendTelemetry", () => {
  const last = { cpuPct: 20, memPct: 40, activeRuns: 1, sentAt: 1_000_000 };
  const same = { cpuPct: 20, memPct: 40, activeRuns: 1 };

  it("always sends the first sample", () => {
    expect(shouldSendTelemetry(null, same, 0)).toBe(true);
  });

  it("skips a 2% CPU delta after 10 seconds", () => {
    expect(shouldSendTelemetry(last, { ...same, cpuPct: 22 }, last.sentAt + 10_000)).toBe(false);
  });

  it("skips even a big change before the 25s minimum interval", () => {
    expect(
      shouldSendTelemetry(last, { ...same, cpuPct: 90, activeRuns: 5 }, last.sentAt + 24_999),
    ).toBe(false);
  });

  it("sends a 5-point CPU or memory delta once 25s passed, in either direction", () => {
    const at = last.sentAt + 25_000;
    expect(shouldSendTelemetry(last, { ...same, cpuPct: 25 }, at)).toBe(true);
    expect(shouldSendTelemetry(last, { ...same, cpuPct: 15 }, at)).toBe(true);
    expect(shouldSendTelemetry(last, { ...same, memPct: 45 }, at)).toBe(true);
    expect(shouldSendTelemetry(last, { ...same, memPct: 35 }, at)).toBe(true);
    expect(shouldSendTelemetry(last, { ...same, cpuPct: 24.9 }, at)).toBe(false);
  });

  it("sends when active runs changed after 25s, and not before", () => {
    expect(shouldSendTelemetry(last, { ...same, activeRuns: 2 }, last.sentAt + 25_000)).toBe(true);
    expect(shouldSendTelemetry(last, { ...same, activeRuns: 2 }, last.sentAt + 5_000)).toBe(false);
  });

  it("sends a heartbeat after 120s even when nothing changed", () => {
    expect(shouldSendTelemetry(last, same, last.sentAt + 119_999)).toBe(false);
    expect(shouldSendTelemetry(last, same, last.sentAt + TELEMETRY_MAX_INTERVAL_MS)).toBe(true);
  });

  it("treats a clock that went backwards as stale", () => {
    expect(shouldSendTelemetry(last, same, last.sentAt - 1)).toBe(true);
  });
});

describe("reportTelemetry", () => {
  const snapshot = { cpuPct: 10, memPct: 20, activeRuns: 0 };

  it("stores a snapshot for an owner or runner", async () => {
    expect(
      (await reportTelemetry({ telemetry: plane }, { credentials: runner, snapshot })).error,
    ).toBeNull();
    expect(plane.telemetry.get(runner.deviceId)).toEqual(snapshot);
  });

  it("is rejected for a guest with UNAUTHORIZED", async () => {
    const result = await reportTelemetry({ telemetry: plane }, { credentials: guest, snapshot });
    expect(result.error?.code).toBe("UNAUTHORIZED");
    expect(plane.telemetry.size).toBe(0);
  });

  it("rejects out-of-range values locally", async () => {
    const result = await reportTelemetry(
      { telemetry: plane },
      { credentials: owner, snapshot: { ...snapshot, cpuPct: 250 } },
    );
    expect(result.error?.code).toBe("INVALID_INPUT");
    expect(plane.calls).toHaveLength(0);
  });
});
