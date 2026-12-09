import { fail, ok, type CryptoResult } from "./errors";
import {
  base64urlDecode,
  base64urlEncode,
  randomBytes,
  toBytes,
  utf8Decode,
  utf8Encode,
} from "./encoding";
import type { KeypairStrings } from "./signing";

const NONCE_BYTES = 12;
const SEALED_BOX_VERSION = 1;

export interface SealedBox {
  readonly version: 1;
  /** base64url raw ephemeral X25519 public key. */
  readonly ephemeralPublicKey: string;
  readonly nonce: string;
  readonly ciphertext: string;
}

/** Generates an X25519 keypair encoded as base64url strings. */
export async function generateExchangeKeypair(): Promise<KeypairStrings> {
  const pair = (await globalThis.crypto.subtle.generateKey("X25519", true, [
    "deriveBits",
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
 * Derives the base64url raw X25519 public key from a stored PKCS#8 private
 * key (credentials keep only the private half). Throws on a malformed key.
 */
export async function deriveExchangePublicKey(privateKey: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    "pkcs8",
    base64urlDecode(privateKey),
    "X25519",
    true,
    ["deriveBits"],
  );
  const jwk = await globalThis.crypto.subtle.exportKey("jwk", key);
  if (typeof jwk.x !== "string") throw new RangeError("Private key has no public part");
  return jwk.x;
}

async function deriveBoxKey(
  privateKey: CryptoKey,
  peerPublicKey: CryptoKey,
  ephemeralPublic: Uint8Array,
  context: string,
): Promise<CryptoKey> {
  const shared = await globalThis.crypto.subtle.deriveBits(
    { name: "X25519", public: peerPublicKey },
    privateKey,
    256,
  );
  const hkdfKey = await globalThis.crypto.subtle.importKey("raw", shared, "HKDF", false, [
    "deriveKey",
  ]);
  return globalThis.crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: ephemeralPublic as BufferSource,
      info: utf8Encode(`dev-mesh/sealed-box/v1\n${context}`),
    },
    hkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Seals arbitrary bytes/text to a recipient X25519 public key
 * (ephemeral-static ECDH + HKDF-SHA-256 + AES-256-GCM). `context` (e.g. the
 * pairing session id) is bound into both the key derivation and the AAD: the
 * box only opens with the identical context. Throws only on a malformed
 * recipient key.
 */
export async function sealPayload(
  recipientPublicKey: string,
  plaintext: string | Uint8Array,
  context: string,
): Promise<SealedBox> {
  const recipientRaw = base64urlDecode(recipientPublicKey);
  const recipient = await globalThis.crypto.subtle.importKey(
    "raw",
    recipientRaw,
    "X25519",
    false,
    [],
  );
  const ephemeral = (await globalThis.crypto.subtle.generateKey("X25519", true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const ephemeralRaw = new Uint8Array(
    await globalThis.crypto.subtle.exportKey("raw", ephemeral.publicKey),
  );
  const boxKey = await deriveBoxKey(ephemeral.privateKey, recipient, ephemeralRaw, context);
  const iv = randomBytes(NONCE_BYTES);
  const sealed = await globalThis.crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8Encode(context), tagLength: 128 },
    boxKey,
    toBytes(plaintext),
  );
  return {
    version: SEALED_BOX_VERSION,
    ephemeralPublicKey: base64urlEncode(ephemeralRaw),
    nonce: base64urlEncode(iv),
    ciphertext: base64urlEncode(new Uint8Array(sealed)),
  };
}

/**
 * Opens a {@link SealedBox}.
 * Any failure (wrong recipient, wrong context, tampering, malformed input)
 * yields `DECRYPT_FAILED`; never throws.
 */
export async function openPayload(
  recipientPrivateKey: string,
  sealedBox: SealedBox,
  context: string,
): Promise<CryptoResult<Uint8Array>> {
  try {
    if (sealedBox.version !== SEALED_BOX_VERSION) throw new RangeError("Unsupported version");
    const ephemeralRaw = base64urlDecode(sealedBox.ephemeralPublicKey);
    const privateKey = await globalThis.crypto.subtle.importKey(
      "pkcs8",
      base64urlDecode(recipientPrivateKey),
      "X25519",
      false,
      ["deriveBits"],
    );
    const ephemeral = await globalThis.crypto.subtle.importKey(
      "raw",
      ephemeralRaw,
      "X25519",
      false,
      [],
    );
    const boxKey = await deriveBoxKey(privateKey, ephemeral, ephemeralRaw, context);
    const iv = base64urlDecode(sealedBox.nonce);
    if (iv.length !== NONCE_BYTES) throw new RangeError("Bad nonce length");
    const plain = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: utf8Encode(context), tagLength: 128 },
      boxKey,
      base64urlDecode(sealedBox.ciphertext),
    );
    return ok(new Uint8Array(plain));
  } catch {
    return fail("DECRYPT_FAILED", "Unable to open sealed box");
  }
}

/** Seals a base64url `workspaceKey` to the recipient's exchange public key. */
export function sealWorkspaceKey(
  recipientPublicKey: string,
  workspaceKey: string,
  context: string,
): Promise<SealedBox> {
  return sealPayload(recipientPublicKey, workspaceKey, context);
}

/** Opens a sealed `workspaceKey`; `DECRYPT_FAILED` on any failure. */
export async function openWorkspaceKey(
  recipientPrivateKey: string,
  sealedBox: SealedBox,
  context: string,
): Promise<CryptoResult<string>> {
  const result = await openPayload(recipientPrivateKey, sealedBox, context);
  if (result.error) return result;
  try {
    return ok(utf8Decode(result.data));
  } catch {
    return fail("DECRYPT_FAILED", "Opened payload is not valid UTF-8");
  }
}
