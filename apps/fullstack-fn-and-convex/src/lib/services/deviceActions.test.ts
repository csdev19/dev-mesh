import { getFunctionName } from "convex/server";
import {
  generateDeviceToken,
  generateExchangeKeypair,
  generateSigningKeypair,
  generateWorkspaceKey,
} from "@dev-mesh/crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { createWebControlPlane, type ConvexLike } from "../control-plane/controlPlane";
import type { WebCredentials } from "../web-keystore/credentials";
import { createMemoryStorage, createWebKeyStore } from "../web-keystore/keyStore";
import { createDeviceActions } from "./deviceActions";

interface Call {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

const ok = (data: unknown) => ({ data, error: null });

function setup(responses: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const run = async (ref: never, args: Record<string, unknown>) => {
    const name = getFunctionName(ref);
    calls.push({ name, args });
    return name in responses ? responses[name] : ok(null);
  };
  const convex = { query: run, mutation: run } as unknown as ConvexLike;
  return { calls, plane: createWebControlPlane(convex, { selfDeviceId: "dev_me" }) };
}

let owner: WebCredentials;
let guest: WebCredentials;

beforeEach(async () => {
  const sign = await generateSigningKeypair();
  const exchange = await generateExchangeKeypair();
  const base = {
    workspaceId: "ws_1",
    deviceId: "dev_me",
    deviceToken: generateDeviceToken(),
    workspaceKey: generateWorkspaceKey(),
    keyVersion: 1,
    convexUrl: "https://example-123.convex.cloud",
  };
  owner = {
    ...base,
    role: "owner",
    deviceName: "Pixel",
    signPublicKey: sign.publicKey,
    signPrivateKey: sign.privateKey,
    exchangePrivateKey: exchange.privateKey,
  };
  guest = { ...base, role: "guest", deviceName: "Web (PWA)" };
});

function actionsFor(credentials: WebCredentials, plane: ReturnType<typeof setup>["plane"]) {
  const keyStore = createWebKeyStore(createMemoryStorage());
  return {
    keyStore,
    actions: createDeviceActions({ credentials, plane, keyStore, now: () => 1_000_000 }),
  };
}

describe("role gating is enforced below the UI", () => {
  it("never calls the control plane when a guest tries an owner operation", async () => {
    const { calls, plane } = setup();
    const { actions } = actionsFor(guest, plane);

    const results = await Promise.all([
      actions.openPairing(),
      actions.approveJoin({
        sessionId: "s",
        code: "ABCD-EFGH",
        assignedRole: "guest",
        confirmedSas: "1234",
      }),
      actions.rejectJoin("s"),
      actions.revokeDevice("d1"),
      actions.rotateKey(),
    ]);

    for (const result of results) {
      expect(result.data).toBeNull();
      expect(result.error?.code).toBe("UNAUTHORIZED");
    }
    expect(calls).toEqual([]);
    expect(actions.can("approvePairing")).toBe(false);
    expect(actions.can("revokeDevice")).toBe(false);
    expect(actions.can("rotateKey")).toBe(false);
    expect(actions.can("sendInbox")).toBe(true);
  });

  it("lets a guest delete only the items its own device sent", async () => {
    const { calls, plane } = setup();
    const { actions } = actionsFor(guest, plane);
    expect((await actions.removeItem({ id: "i1", sourceDeviceId: "dev_other" })).error?.code).toBe(
      "UNAUTHORIZED",
    );
    expect((await actions.togglePin({ id: "i1" })).error?.code).toBe("UNAUTHORIZED");
    expect(calls).toEqual([]);
    expect((await actions.removeItem({ id: "i2", sourceDeviceId: "dev_me" })).error).toBeNull();
    expect(calls.map((c) => c.name)).toEqual(["inboxItems:remove"]);
  });

  it("lets an owner reach the control plane", async () => {
    const { calls, plane } = setup();
    const { actions } = actionsFor(owner, plane);
    expect((await actions.revokeDevice("d1")).error).toBeNull();
    expect(calls.map((c) => c.name)).toEqual(["devices:revoke"]);
    expect((await actions.removeItem({ id: "i1", sourceDeviceId: "dev_other" })).error).toBeNull();
  });
});

describe("inbox send and decrypt", () => {
  it("asks for confirmation before sending a secret and sends nothing", async () => {
    const { calls, plane } = setup();
    const { actions } = actionsFor(guest, plane);
    const result = await actions.sendInbox({
      text: "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      confirmed: false,
    });
    expect(result.error?.code).toBe("SECRET_CONFIRMATION_REQUIRED");
    expect(calls).toEqual([]);
  });

  it("sends a confirmed secret with a two-minute TTL, as ciphertext only", async () => {
    const { calls, plane } = setup({ "inboxItems:send": ok({ id: "item_1" }) });
    const { actions } = actionsFor(guest, plane);
    const text = "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const result = await actions.sendInbox({ text, confirmed: true });
    expect(result.error).toBeNull();
    expect(result.data).toMatchObject({ id: "item_1", hasSecret: true, ttlMs: 120_000 });
    const sent = calls[0]!;
    expect(sent.name).toBe("inboxItems:send");
    expect(sent.args["expiresAt"]).toBe(1_000_000 + 120_000);
    expect(JSON.stringify(sent.args)).not.toContain("wJalrXUtnFEMI");
    expect(sent.args["sourceDeviceId"]).toBe("dev_me");
  });

  it("uses the long TTL for ordinary text", async () => {
    const { plane } = setup({ "inboxItems:send": ok({ id: "item_2" }) });
    const { actions } = actionsFor(guest, plane);
    const result = await actions.sendInbox({ text: "bun test --filter web", confirmed: false });
    expect(result.data?.ttlMs).toBe(7 * 24 * 60 * 60_000);
  });

  it("decrypts what it sent and shows a row under another key version as unreadable", async () => {
    const { calls, plane } = setup({ "inboxItems:send": ok({ id: "item_3" }) });
    const { actions } = actionsFor(guest, plane);
    await actions.sendInbox({ text: "ssh goodspeed", title: "host", confirmed: false });
    const sent = calls[0]!.args as { ciphertext: string; nonce: string; keyVersion: number };

    const page = {
      items: [
        {
          id: "item_3",
          ciphertext: sent.ciphertext,
          nonce: sent.nonce,
          keyVersion: sent.keyVersion,
          kind: "note" as const,
          sourceDeviceId: "dev_me",
          pinned: false,
          createdAt: 1,
        },
        {
          id: "item_old",
          ciphertext: sent.ciphertext,
          nonce: sent.nonce,
          keyVersion: 9,
          kind: "note" as const,
          pinned: false,
          createdAt: 2,
        },
      ],
    };
    const result = await actions.decryptInbox(page);
    expect(result.error).toBeNull();
    const [good, stale] = result.data!.items;
    expect(good).toMatchObject({
      readable: true,
      payload: { text: "ssh goodspeed", title: "host" },
    });
    expect(stale).toMatchObject({ id: "item_old", readable: false });
  });
});

describe("syncKey", () => {
  it("does nothing when no rotated key is waiting", async () => {
    const { calls, plane } = setup({ "devices:getMyEncryptedKey": ok(null) });
    const { actions } = actionsFor(guest, plane);
    expect(await actions.syncKey()).toEqual({ data: null, error: null });
    expect(calls.map((c) => c.name)).toEqual(["devices:getMyEncryptedKey"]);
  });
});

describe("attachTerminal", () => {
  const input = {
    targetDeviceId: "dev_host",
    sessionName: "main",
    runnerSignPublicKey: "runner-key",
  };

  it("refuses a guest below the UI without touching the control plane", async () => {
    const { calls, plane } = setup();
    const { actions } = actionsFor(guest, plane);
    expect(actions.can("openTerminal")).toBe(false);
    const result = await actions.attachTerminal(input);
    expect(result.data).toBeNull();
    expect(result.error?.code).toBe("UNAUTHORIZED");
    expect(calls).toEqual([]);
  });

  it("refuses a runner device", async () => {
    const { plane } = setup();
    const { actions } = actionsFor({ ...guest, role: "runner" }, plane);
    expect(actions.can("openTerminal")).toBe(false);
    expect((await actions.attachTerminal(input)).error?.code).toBe("UNAUTHORIZED");
  });

  it("builds an attach plan for an owner", async () => {
    const { plane } = setup();
    const { actions } = actionsFor(owner, plane);
    expect(actions.can("openTerminal")).toBe(true);
    const result = await actions.attachTerminal(input);
    expect(result.error).toBeNull();
    expect(result.data!.expectedRunnerSignPublicKey).toBe("runner-key");
    expect(result.data!.roomId).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
  });

  it("uses the key pinned at pairing and refuses a listing that disagrees with it", async () => {
    const { plane } = setup();
    const { actions, keyStore } = actionsFor(owner, plane);
    const pinnedKey = (await generateSigningKeypair()).publicKey;
    const pinned = await keyStore.pin({
      deviceId: "dev_host",
      name: "goodspeed",
      role: "runner",
      signPublicKey: pinnedKey,
    });
    expect(pinned.error).toBeNull();
    const mismatch = await actions.attachTerminal(input);
    expect(mismatch.data).toBeNull();
    expect(mismatch.error?.message).toMatch(/Host key changed — re-pair or verify this device/);
    const match = await actions.attachTerminal({ ...input, runnerSignPublicKey: pinnedKey });
    expect(match.data!.expectedRunnerSignPublicKey).toBe(pinnedKey);
    expect(match.data!.hostKey.firstUse).toBe(false);
  });

  describe("trust on first use", () => {
    it("flags the first attach, shows a fingerprint, and pins only on commit", async () => {
      const { plane } = setup();
      const { actions, keyStore } = actionsFor(owner, plane);
      const hostKey = (await generateSigningKeypair()).publicKey;
      const first = await actions.attachTerminal({ ...input, runnerSignPublicKey: hostKey });
      expect(first.data!.hostKey.firstUse).toBe(true);
      expect(first.data!.hostKey.fingerprint).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
      // Nothing is remembered until the attach succeeded and the drawer commits.
      expect(await keyStore.getHostKey(owner.workspaceId, "dev_host")).toBeNull();
      await first.data!.hostKey.commit();
      expect(await keyStore.getHostKey(owner.workspaceId, "dev_host")).toBe(hostKey);
      // A host key is not a verified pairing pin.
      expect(await keyStore.getPin("dev_host")).toBeNull();

      const second = await actions.attachTerminal({ ...input, runnerSignPublicKey: hostKey });
      expect(second.data!.hostKey.firstUse).toBe(false);
      expect(second.data!.expectedRunnerSignPublicKey).toBe(hostKey);
    });

    it("treats a different key after the first attach as fatal and never updates the pin", async () => {
      const { plane } = setup();
      const { actions, keyStore } = actionsFor(owner, plane);
      const hostKey = (await generateSigningKeypair()).publicKey;
      const impostor = (await generateSigningKeypair()).publicKey;
      const first = await actions.attachTerminal({ ...input, runnerSignPublicKey: hostKey });
      await first.data!.hostKey.commit();

      const changed = await actions.attachTerminal({ ...input, runnerSignPublicKey: impostor });
      expect(changed.data).toBeNull();
      expect(changed.error?.message).toMatch(/Host key changed — re-pair or verify this device/);
      expect(await keyStore.getHostKey(owner.workspaceId, "dev_host")).toBe(hostKey);
      // Even a direct write cannot replace the remembered key.
      const overwrite = await keyStore.pinHostKey(owner.workspaceId, "dev_host", impostor, 1);
      expect(overwrite.error).not.toBeNull();
      expect(await keyStore.getHostKey(owner.workspaceId, "dev_host")).toBe(hostKey);
    });

    it("scopes the remembered key to the workspace", async () => {
      const { plane } = setup();
      const { actions, keyStore } = actionsFor(owner, plane);
      const hostKey = (await generateSigningKeypair()).publicKey;
      const first = await actions.attachTerminal({ ...input, runnerSignPublicKey: hostKey });
      await first.data!.hostKey.commit();
      expect(await keyStore.getHostKey("ws_other", "dev_host")).toBeNull();
    });
  });
});
