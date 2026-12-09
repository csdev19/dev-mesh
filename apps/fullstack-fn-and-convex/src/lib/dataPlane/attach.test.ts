import { parseAttachTicket, verifyAttachTicket, createNonceCache } from "@dev-mesh/application";
import { generateSigningKeypair, generateWorkspaceKey } from "@dev-mesh/crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { WebCredentials } from "../web-keystore/credentials";
import { createAttachPlan, mintPtyTicket } from "./attach";

const NOW = 1_800_000_000_000;
let owner: WebCredentials;
let guest: WebCredentials;
let runner: WebCredentials;

beforeEach(async () => {
  const sign = await generateSigningKeypair();
  const base = {
    workspaceId: "ws_1",
    deviceId: "dev_browser",
    deviceToken: "t".repeat(32),
    workspaceKey: generateWorkspaceKey(),
    keyVersion: 1,
    convexUrl: "https://example-123.convex.cloud",
    deviceName: "Pixel",
  };
  owner = {
    ...base,
    role: "owner",
    signPublicKey: sign.publicKey,
    signPrivateKey: sign.privateKey,
    exchangePrivateKey: "x",
  };
  guest = { ...base, role: "guest" };
  runner = {
    ...base,
    role: "runner",
    signPublicKey: sign.publicKey,
    signPrivateKey: sign.privateKey,
  };
});

describe("mintPtyTicket", () => {
  it("signs a pty ticket for the target device and session that the host accepts", async () => {
    const result = await mintPtyTicket(owner, {
      targetDeviceId: "dev_host",
      sessionName: "main",
      nowMs: NOW,
    });
    expect(result.error).toBeNull();
    const ticket = result.data!;
    const body = parseAttachTicket(ticket)!.body;
    expect(body).toMatchObject({
      purpose: "pty",
      workspaceId: "ws_1",
      issuerDeviceId: "dev_browser",
      targetDeviceId: "dev_host",
      name: "main",
    });
    expect(body.expiresAt - body.issuedAt).toBeLessThanOrEqual(60_000);

    const verified = await verifyAttachTicket({
      ticket,
      ownerPublicKeys: [
        { deviceId: "dev_browser", signPublicKey: owner.signPublicKey!, role: "owner" },
      ],
      expected: { workspaceId: "ws_1", targetDeviceId: "dev_host", purpose: "pty", name: "main" },
      seenNonces: createNonceCache(),
      nowMs: NOW + 1000,
    });
    expect(verified.ok).toBe(true);
  });

  it("defaults to a short lifetime and mints a different nonce each time", async () => {
    const input = { targetDeviceId: "dev_host", sessionName: "main", nowMs: NOW };
    const a = parseAttachTicket((await mintPtyTicket(owner, input)).data!)!.body;
    const b = parseAttachTicket((await mintPtyTicket(owner, input)).data!)!.body;
    expect(a.expiresAt - a.issuedAt).toBe(30_000);
    expect(a.nonce).not.toBe(b.nonce);
  });

  it("accepts a ttl up to 60 s and refuses anything longer, before signing", async () => {
    const input = { targetDeviceId: "dev_host", sessionName: "main", nowMs: NOW };
    expect((await mintPtyTicket(owner, { ...input, ttlMs: 60_000 })).error).toBeNull();
    for (const ttlMs of [60_001, 3_600_000, 0, -1, 1.5]) {
      const result = await mintPtyTicket(owner, { ...input, ttlMs });
      expect(result.data).toBeNull();
      expect(result.error?.code).toBe("INVALID_INPUT");
    }
  });

  it.each([
    ["guest", () => guest],
    ["runner", () => runner],
  ])("refuses a %s: only owners open terminals", async (_name, who) => {
    const result = await mintPtyTicket(who(), {
      targetDeviceId: "dev_host",
      sessionName: "main",
      nowMs: NOW,
    });
    expect(result.data).toBeNull();
    expect(result.error?.code).toBe("UNAUTHORIZED");
  });
});

describe("createAttachPlan", () => {
  const input = {
    targetDeviceId: "dev_host",
    sessionName: "main",
    runnerSignPublicKey: "runner-key",
  };

  it("derives a room id and carries what the handshake needs", async () => {
    const result = await createAttachPlan({ credentials: owner, ...input });
    const plan = result.data!;
    expect(plan.roomId).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
    expect(plan.identity.deviceId).toBe("dev_browser");
    expect(plan.expectedRunnerSignPublicKey).toBe("runner-key");
    expect(plan.targetDeviceId).toBe("dev_host");
    expect(plan.sessionName).toBe("main");
    const other = await createAttachPlan({
      credentials: owner,
      ...input,
      sessionName: "other",
    });
    expect(other.data!.roomId).not.toBe(plan.roomId);
  });

  it("mints a fresh single-use ticket per call", async () => {
    const plan = (await createAttachPlan({ credentials: owner, ...input, now: () => NOW })).data!;
    const [a, b] = [await plan.mintTicket(), await plan.mintTicket()];
    expect(a.data).not.toBe(b.data);
    expect(parseAttachTicket(a.data!)!.body.issuedAt).toBe(NOW);
  });

  it.each([
    ["guest", () => guest],
    ["runner", () => runner],
  ])("refuses a %s", async (_name, who) => {
    const result = await createAttachPlan({ credentials: who(), ...input });
    expect(result.data).toBeNull();
    expect(result.error?.code).toBe("UNAUTHORIZED");
  });
});
