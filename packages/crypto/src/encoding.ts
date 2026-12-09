const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** A byte buffer backed by a plain `ArrayBuffer` (accepted by WebCrypto). */
export type Bytes = Uint8Array<ArrayBuffer>;

export function utf8Encode(value: string): Bytes {
  return textEncoder.encode(value) as Bytes;
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

/** Normalizes string-or-bytes input into bytes. */
export function toBytes(value: string | Uint8Array): Bytes {
  return typeof value === "string" ? utf8Encode(value) : (new Uint8Array(value) as Bytes);
}

export function concatBytes(...parts: readonly Uint8Array[]): Bytes {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out as Bytes;
}

export function randomBytes(length: number): Bytes {
  const out = new Uint8Array(length);
  globalThis.crypto.getRandomValues(out);
  return out as Bytes;
}

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

/** Unpadded base64url encoding (RFC 4648 section 5). */
export function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decodes unpadded base64url. Throws `RangeError` on malformed input. */
export function base64urlDecode(value: string): Bytes {
  if (!BASE64URL_PATTERN.test(value) || value.length % 4 === 1) {
    throw new RangeError("Invalid base64url string");
  }
  const padded =
    value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out as Bytes;
}

/** Non-throwing variant of {@link base64urlDecode}. */
export function tryBase64urlDecode(value: string): Bytes | null {
  try {
    return base64urlDecode(value);
  } catch {
    return null;
  }
}

/**
 * Deterministic JSON: object keys sorted by code unit order at every depth, no
 * whitespace, `undefined` object members omitted. Throws `TypeError` for values
 * JSON cannot represent unambiguously (non-finite numbers, bigint, functions,
 * symbols, cycles).
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set());
}

function serialize(value: unknown, stack: Set<object>): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("Cannot canonicalize non-finite number");
      return JSON.stringify(value);
    case "object":
      break;
    default:
      throw new TypeError(`Cannot canonicalize value of type ${typeof value}`);
  }
  const obj = value as object;
  if (stack.has(obj)) throw new TypeError("Cannot canonicalize circular structure");
  stack.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj.map((item) => (item === undefined ? "null" : serialize(item, stack))).join(",")}]`;
    }
    const record = obj as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of Object.keys(record).sort()) {
      const member = record[key];
      if (member === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${serialize(member, stack)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    stack.delete(obj);
  }
}

// Crockford Base32 alphabet: no I, L, O, U.
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PAIRING_CODE_LENGTH = 8;

/**
 * Generates a random 8-character Crockford Base32 pairing code (40 bits),
 * formatted `XXXX-XXXX`.
 */
export function generatePairingCode(): string {
  const bytes = randomBytes(PAIRING_CODE_LENGTH);
  let raw = "";
  // 256 is a multiple of 32, so `& 31` is unbiased.
  for (const byte of bytes) raw += CROCKFORD_ALPHABET.charAt(byte & 31);
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/**
 * Normalizes user-typed input to `XXXX-XXXX`: case-insensitive, ignores
 * hyphens and whitespace, maps Crockford look-alikes (I/L to 1, O to 0).
 * Returns `null` if the input is not a valid 8-character code.
 */
export function normalizePairingCode(input: string): string | null {
  const cleaned = input
    .replace(/[\s-]/g, "")
    .toUpperCase()
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  if (cleaned.length !== PAIRING_CODE_LENGTH) return null;
  for (const char of cleaned) {
    if (!CROCKFORD_ALPHABET.includes(char)) return null;
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}
