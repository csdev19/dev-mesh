import {
  base64urlEncode,
  canonicalJson,
  normalizePairingCode,
  randomBytes,
  toBytes,
  tryBase64urlDecode,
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

/**
 * A short, human-comparable fingerprint of a device's signing public key: the
 * first 16 hex characters of its SHA-256, in four groups (`ab12 cd34 ef56 7890`).
 * It exists so an owner can compare a device's identity out-of-band before
 * pinning it; 64 bits is enough to make a substituted key obvious by eye, and
 * it never replaces the full key in any check.
 */
export async function signKeyFingerprint(signPublicKey: string): Promise<string> {
  const hex = (await sha256Hex(signPublicKey)).slice(0, 16);
  return hex.replace(/(.{4})(?=.)/g, "$1 ");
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

/** What the joining device says about itself; every field is covered by the SAS. */
export interface SasJoinerIdentity {
  readonly name: string;
  readonly platform: string;
  readonly arch?: string | undefined;
  readonly capabilities: readonly string[];
  readonly tailscaleHost?: string | undefined;
  /** base64url raw Ed25519 public key. */
  readonly signPublicKey: string;
  /** base64url raw X25519 public key. */
  readonly exchangePublicKey: string;
}

/** The owner device that opened the pairing session; covered by the SAS on both sides. */
export interface SasOwnerIdentity {
  readonly name: string;
  /** base64url raw Ed25519 public key. */
  readonly signPublicKey: string;
}

export interface SasInput {
  /** The pairing code; normalized before use. */
  readonly code: string;
  readonly owner: SasOwnerIdentity;
  readonly joiner: SasJoinerIdentity;
}

const SAS_DOMAIN = "dev-mesh/sas/v1\n";
const RAW_PUBLIC_KEY_BYTES = 32;

function requirePublicKey(label: string, value: string): void {
  const bytes = tryBase64urlDecode(value);
  if (bytes === null || bytes.length !== RAW_PUBLIC_KEY_BYTES || base64urlEncode(bytes) !== value) {
    throw new RangeError(`${label} is not a canonical base64url 32-byte public key`);
  }
}

/**
 * 4-digit Short Authentication String over the whole pairing transcript:
 * the first 32 bits of `SHA-256("dev-mesh/sas/v1\n" || canonicalJson({code,
 * owner, joiner}))` modulo 10000. The joiner identity (name, platform, arch,
 * capabilities, tailscaleHost and both public keys) and the owner identity
 * (name and signing key) are all bound, so changing any field in the control
 * plane changes the digits the humans compare.
 *
 * Throws `RangeError` for an unusable code or any key that is not a canonical
 * base64url 32-byte value; callers map that to a rejected request.
 */
export async function deriveSasCode(input: SasInput): Promise<string> {
  const code = normalizePairingCode(input.code);
  if (code === null) throw new RangeError("Invalid pairing code");
  requirePublicKey("owner.signPublicKey", input.owner.signPublicKey);
  requirePublicKey("joiner.signPublicKey", input.joiner.signPublicKey);
  requirePublicKey("joiner.exchangePublicKey", input.joiner.exchangePublicKey);

  const { owner, joiner } = input;
  const transcript = {
    v: 1,
    code,
    owner: { name: owner.name, signPublicKey: owner.signPublicKey },
    joiner: {
      name: joiner.name,
      platform: joiner.platform,
      arch: joiner.arch,
      capabilities: [...joiner.capabilities],
      tailscaleHost: joiner.tailscaleHost,
      signPublicKey: joiner.signPublicKey,
      exchangePublicKey: joiner.exchangePublicKey,
    },
  };
  const hash = await digest(utf8Encode(SAS_DOMAIN + canonicalJson(transcript)));
  const view = new DataView(hash.buffer, hash.byteOffset, hash.byteLength);
  return String(view.getUint32(0) % 10000).padStart(4, "0");
}
