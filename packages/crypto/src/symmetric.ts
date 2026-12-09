import { fail, ok, type CryptoResult } from "./errors";
import {
  base64urlDecode,
  base64urlEncode,
  canonicalJson,
  randomBytes,
  toBytes,
  utf8Decode,
} from "./encoding";

const KEY_BYTES = 32;
const NONCE_BYTES = 12;

export interface EncryptedBlob {
  /** base64url AES-GCM ciphertext including the 128-bit tag. */
  readonly ciphertext: string;
  /** base64url 96-bit random IV. */
  readonly nonce: string;
}

export interface RecordAadInput {
  readonly workspaceId: string;
  readonly recordType: string;
  readonly recordId: string;
  readonly keyVersion?: number;
}

/**
 * Canonical AAD binding a ciphertext to `workspaceId + recordType + recordId`
 * (and optionally the key version), so ciphertexts cannot be moved between
 * records.
 */
export function buildRecordAad(input: RecordAadInput): string {
  return canonicalJson(input);
}

/** Generates a random 256-bit workspace key, base64url encoded. */
export function generateWorkspaceKey(): string {
  return base64urlEncode(randomBytes(KEY_BYTES));
}

async function importAesKey(key: string, usage: "encrypt" | "decrypt"): Promise<CryptoKey> {
  const raw = base64urlDecode(key);
  if (raw.length !== KEY_BYTES) throw new RangeError("Workspace key must be 32 bytes");
  return globalThis.crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [usage]);
}

/**
 * AES-256-GCM encryption with a fresh random 96-bit IV. `aad` is authenticated
 * but not encrypted. Throws only on programmer error (malformed key).
 */
export async function encryptPayload(
  key: string,
  plaintext: string | Uint8Array,
  aad: string | Uint8Array,
): Promise<EncryptedBlob> {
  const aesKey = await importAesKey(key, "encrypt");
  const iv = randomBytes(NONCE_BYTES);
  const sealed = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: toBytes(aad), tagLength: 128 },
    aesKey,
    toBytes(plaintext),
  );
  return { ciphertext: base64urlEncode(new Uint8Array(sealed)), nonce: base64urlEncode(iv) };
}

/**
 * Decrypts an {@link EncryptedBlob}. Any failure (bad key, tampered
 * ciphertext/nonce, wrong AAD, malformed encoding) yields a `DECRYPT_FAILED`
 * result; it never throws.
 */
export async function decryptPayload(
  key: string,
  ciphertext: string,
  nonce: string,
  aad: string | Uint8Array,
): Promise<CryptoResult<Uint8Array>> {
  try {
    const aesKey = await importAesKey(key, "decrypt");
    const iv = base64urlDecode(nonce);
    if (iv.length !== NONCE_BYTES) throw new RangeError("Bad nonce length");
    const plain = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: toBytes(aad), tagLength: 128 },
      aesKey,
      base64urlDecode(ciphertext),
    );
    return ok(new Uint8Array(plain));
  } catch {
    return fail("DECRYPT_FAILED", "Unable to decrypt payload");
  }
}

/** Like {@link decryptPayload} but decodes the plaintext as UTF-8. */
export async function decryptPayloadText(
  key: string,
  ciphertext: string,
  nonce: string,
  aad: string | Uint8Array,
): Promise<CryptoResult<string>> {
  const result = await decryptPayload(key, ciphertext, nonce, aad);
  if (result.error) return result;
  try {
    return ok(utf8Decode(result.data));
  } catch {
    return fail("DECRYPT_FAILED", "Decrypted payload is not valid UTF-8");
  }
}
