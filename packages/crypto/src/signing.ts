import { base64urlDecode, base64urlEncode, canonicalJson, utf8Encode } from "./encoding";

export interface KeypairStrings {
  /** base64url raw public key (32 bytes). */
  readonly publicKey: string;
  /** base64url PKCS#8 private key. Never leaves the device. */
  readonly privateKey: string;
}

const SIGNATURE_CONTEXT = "dev-mesh/signature/v1\n";

function signedBytes(payload: unknown): Uint8Array<ArrayBuffer> {
  return utf8Encode(SIGNATURE_CONTEXT + canonicalJson(payload));
}

/** Generates an extractable Ed25519 keypair encoded as base64url strings. */
export async function generateSigningKeypair(): Promise<KeypairStrings> {
  const pair = (await globalThis.crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const [publicRaw, privatePkcs8] = await Promise.all([
    globalThis.crypto.subtle.exportKey("raw", pair.publicKey),
    globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey),
  ]);
  return {
    publicKey: base64urlEncode(new Uint8Array(publicRaw)),
    privateKey: base64urlEncode(new Uint8Array(privatePkcs8)),
  };
}

/**
 * Signs the canonical JSON of `payload` (domain-separated). Returns a base64url
 * signature. Throws on a malformed private key or non-canonicalizable payload.
 */
export async function signCanonical(privateKey: string, payload: unknown): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    base64urlDecode(privateKey),
    "Ed25519",
    false,
    ["sign"],
  );
  const signature = await globalThis.crypto.subtle.sign("Ed25519", key, signedBytes(payload));
  return base64urlEncode(new Uint8Array(signature));
}

/**
 * Verifies a signature over the canonical JSON of `payload`. Never throws:
 * malformed keys, signatures or payloads yield `false` (the caller maps this
 * to `INVALID_SIGNATURE`).
 */
export async function verifyCanonical(
  publicKey: string,
  payload: unknown,
  signature: string,
): Promise<boolean> {
  try {
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      base64urlDecode(publicKey),
      "Ed25519",
      false,
      ["verify"],
    );
    return await globalThis.crypto.subtle.verify(
      "Ed25519",
      key,
      base64urlDecode(signature),
      signedBytes(payload),
    );
  } catch {
    return false;
  }
}
