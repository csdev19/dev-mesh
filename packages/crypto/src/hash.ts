import {
  base64urlEncode,
  concatBytes,
  normalizePairingCode,
  randomBytes,
  tryBase64urlDecode,
  toBytes,
  utf8Encode,
} from "./encoding";

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

async function digest(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", data));
}

/** Lowercase hex SHA-256 of a string (UTF-8) or bytes. */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  return toHex(await digest(toBytes(input)));
}

/** Generates a 256-bit bearer `deviceToken` (base64url, 43 chars). */
export function generateDeviceToken(): string {
  return base64urlEncode(randomBytes(32));
}

/**
 * Hashes a bearer token for storage. Convex only ever stores this value.
 * Stable for a given token.
 */
export async function hashToken(token: string): Promise<string> {
  return sha256Hex(`dev-mesh/token/v1:${token}`);
}

/**
 * Hash of a pairing code for server-side lookup. The code is normalized first,
 * so `abcd-efgh`, `ABCDEFGH` and look-alike typos map to the same hash.
 * Returns `null` if the code is malformed.
 */
export async function hashPairingCode(code: string): Promise<string | null> {
  const normalized = normalizePairingCode(code);
  if (normalized === null) return null;
  return sha256Hex(`dev-mesh/pairing-code/v1:${normalized}`);
}

/**
 * Opaque, non-reversible workspace identifier derived from the `workspaceKey`
 * (base64url). Safe to store in Convex.
 */
export async function deriveWorkspaceHash(workspaceKey: string): Promise<string> {
  return sha256Hex(`dev-mesh/workspace-hash/v1:${workspaceKey}`);
}

/**
 * 4-digit Short Authentication String: first 32 bits of
 * `SHA-256(normalizedCode || exchangePublicKey)` modulo 10000. Both devices
 * compute it independently; the owner compares them before approving.
 *
 * `exchangePublicKey` is the base64url public key. The code is normalized when
 * valid, otherwise used as given (never throws).
 */
export async function deriveSasCode(code: string, exchangePublicKey: string): Promise<string> {
  const normalized = normalizePairingCode(code) ?? code;
  const keyBytes = tryBase64urlDecode(exchangePublicKey) ?? utf8Encode(exchangePublicKey);
  const hash = await digest(concatBytes(utf8Encode(normalized), keyBytes));
  const view = new DataView(hash.buffer, hash.byteOffset, hash.byteLength);
  return String(view.getUint32(0) % 10000).padStart(4, "0");
}
