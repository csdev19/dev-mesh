/**
 * Protocol version for Dev Mesh end-to-end encrypted and signed envelopes.
 */
export const CRYPTO_PROTOCOL_VERSION = 1 as const;

export type { CryptoError, CryptoErrorCode, CryptoResult } from "./errors";
export {
  base64urlDecode,
  base64urlEncode,
  canonicalJson,
  generatePairingCode,
  normalizePairingCode,
  tryBase64urlDecode,
} from "./encoding";
export type { SasInput, SasJoinerIdentity, SasOwnerIdentity } from "./hash";
export {
  deriveSasCode,
  deriveWorkspaceHash,
  generateDeviceToken,
  hashPairingCode,
  hashToken,
  sha256Hex,
  signKeyFingerprint,
} from "./hash";
export {
  buildRecordAad,
  decryptPayload,
  decryptPayloadText,
  encryptPayload,
  generateWorkspaceKey,
} from "./symmetric";
export type { EncryptedBlob, RecordAadInput } from "./symmetric";
export { generateSigningKeypair, signCanonical, verifyCanonical } from "./signing";
export type { KeypairStrings } from "./signing";
export {
  deriveExchangePublicKey,
  generateExchangeKeypair,
  openPayload,
  openWorkspaceKey,
  sealPayload,
  sealWorkspaceKey,
} from "./sealedBox";
export type { SealedBox } from "./sealedBox";
