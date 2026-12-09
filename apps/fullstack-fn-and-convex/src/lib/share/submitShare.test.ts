import { describe, expect, it } from "vitest";
import { SECRET_INBOX_TTL_MS, DEFAULT_INBOX_TTL_MS, inboxItemAad } from "@dev-mesh/application";
import { decryptPayloadText, generateWorkspaceKey, hashToken } from "@dev-mesh/crypto";
import { InboxPayloadSchema } from "@dev-mesh/domain/schemas";
import { createConvexInboxPort, type ConvexLike } from "../inbox/convexInboxPort";
import type { WebCredentials } from "../web-keystore/credentials";
import { analyzeShare } from "./analyzeShare";
import { submitShare } from "./submitShare";

const NOW = 1_700_000_000_000;
const OPENAI_KEY = `sk-${"proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD"}`;

const credentials: WebCredentials = {
  workspaceId: "ws_1",
  deviceId: "dev_web",
  deviceToken: "web-device-token-AAAAAAAAAAAAAAAA",
  workspaceKey: generateWorkspaceKey(),
  keyVersion: 1,
  convexUrl: "https://example-123.convex.cloud",
  role: "guest",
  deviceName: "Web (PWA)",
};

/** A control plane that accepts any send and keeps what it received. */
function recordingConvex() {
  const sent: Record<string, unknown>[] = [];
  const convex: ConvexLike = {
    query: async () => ({ data: null, error: null }),
    mutation: async (_ref, args) => {
      sent.push(args);
      return { data: { id: "item_1", expiresAt: args.expiresAt }, error: null };
    },
  };
  return { sent, inbox: createConvexInboxPort(convex) };
}

function run(text: string, confirmed: boolean, inbox: ReturnType<typeof recordingConvex>["inbox"]) {
  const analysis = analyzeShare({ text, title: "From Pixel" })!;
  return submitShare({
    credentials,
    analysis,
    confirmed,
    itemId: "share-1",
    inbox,
    now: () => NOW,
  });
}

describe("submitShare", () => {
  it("sends one encrypted item as a guest with the hashed device token", async () => {
    const { sent, inbox } = recordingConvex();
    const result = await run("http://localhost:5173/checkout", false, inbox);

    expect(result.status).toBe("sent");
    expect(sent).toHaveLength(1);
    const args = sent[0]!;
    expect(args.workspaceId).toBe("ws_1");
    expect(args.tokenHash).toBe(await hashToken(credentials.deviceToken));
    expect(args.kind).toBe("localhost_url");
    expect(args.sourceDeviceId).toBe("dev_web");
    expect(args.itemId).toBe("share-1");
    expect(args.expiresAt).toBe(NOW + DEFAULT_INBOX_TTL_MS);
    // Only ciphertext leaves the device.
    expect(JSON.stringify(args)).not.toContain("localhost:5173");
  });

  it("encrypts the payload under the workspace key with the inbox AAD", async () => {
    const { sent, inbox } = recordingConvex();
    await run("git status", false, inbox);
    const args = sent[0]!;
    const plain = await decryptPayloadText(
      credentials.workspaceKey,
      args.ciphertext as string,
      args.nonce as string,
      inboxItemAad("ws_1", 1),
    );
    expect(plain.error).toBeNull();
    const payload = InboxPayloadSchema.parse(JSON.parse(plain.data as string));
    expect(payload).toMatchObject({
      text: "git status",
      title: "From Pixel",
      sourceHost: "web-share",
    });
  });

  it("blocks an unconfirmed secret before any network call", async () => {
    const { sent, inbox } = recordingConvex();
    const result = await run(`OPENAI_API_KEY=${OPENAI_KEY}`, false, inbox);
    expect(result.status).toBe("needs_confirmation");
    expect(sent).toHaveLength(0);
  });

  it("sends a confirmed secret with the 2-minute TTL", async () => {
    const { sent, inbox } = recordingConvex();
    const result = await run(`OPENAI_API_KEY=${OPENAI_KEY}`, true, inbox);
    expect(result.status).toBe("sent");
    expect(sent[0]!.expiresAt).toBe(NOW + SECRET_INBOX_TTL_MS);
    expect(SECRET_INBOX_TTL_MS).toBe(120_000);
  });

  it("surfaces a control-plane refusal as a failure", async () => {
    const inbox = createConvexInboxPort({
      query: async () => null,
      mutation: async () => ({
        data: null,
        error: { code: "UNAUTHORIZED", message: "Device revoked." },
      }),
    });
    const result = await run("hello", false, inbox);
    expect(result).toMatchObject({ status: "failed", code: "UNAUTHORIZED" });
  });
});
