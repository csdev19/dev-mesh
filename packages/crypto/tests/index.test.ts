import { describe, expect, it } from "vitest";
import {
  CRYPTO_PROTOCOL_VERSION,
  type DeviceKeyRole,
  type EncryptedPayload,
  type SignedEnvelope,
} from "../src/index";

describe("@dev-mesh/crypto", () => {
  it("exposes protocol version 1", () => {
    expect(CRYPTO_PROTOCOL_VERSION).toBe(1);
  });

  it("supports typed envelope and payload contracts", () => {
    const role: DeviceKeyRole = "signing";
    const envelope: SignedEnvelope<{ ping: boolean }> = {
      version: CRYPTO_PROTOCOL_VERSION,
      keyId: "key-1",
      role,
      payload: { ping: true },
      signature: "sig",
      issuedAt: 0,
    };
    const encrypted: EncryptedPayload = {
      version: CRYPTO_PROTOCOL_VERSION,
      senderKeyId: "key-1",
      recipientKeyId: "key-2",
      nonce: "nonce",
      ciphertext: "ciphertext",
    };

    expect(envelope.version).toBe(CRYPTO_PROTOCOL_VERSION);
    expect(encrypted.version).toBe(CRYPTO_PROTOCOL_VERSION);
  });
});
