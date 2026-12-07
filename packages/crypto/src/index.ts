/**
 * Protocol version for Dev Mesh end-to-end encrypted and signed envelopes.
 */
export const CRYPTO_PROTOCOL_VERSION = 1 as const;

/**
 * Role a device cryptographic keypair serves within a Dev Mesh.
 */
export type DeviceKeyRole = "identity" | "signing" | "key-exchange";

/**
 * Signed control-plane or peer-to-peer message envelope.
 */
export interface SignedEnvelope<TPayload = unknown> {
  readonly version: typeof CRYPTO_PROTOCOL_VERSION;
  readonly keyId: string;
  readonly role: DeviceKeyRole;
  readonly payload: TPayload;
  readonly signature: string;
  readonly issuedAt: number;
}

/**
 * End-to-end encrypted payload wrapper for mesh relay messages.
 */
export interface EncryptedPayload {
  readonly version: typeof CRYPTO_PROTOCOL_VERSION;
  readonly senderKeyId: string;
  readonly recipientKeyId: string;
  readonly nonce: string;
  readonly ciphertext: string;
}
