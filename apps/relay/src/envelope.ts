/**
 * The only bytes of a message the relay reads: `role byte (1) | payload length u32 big-endian (4)`.
 * The payload that follows is end-to-end ciphertext (or a signed handshake message) and is
 * forwarded untouched. Keep this file free of any cryptography: see `zeroKnowledge.test.ts`.
 */
export type PeerRole = "runner" | "browser";

export const ROLE_BYTE = { control: 0, runner: 1, browser: 2 } as const;
export const HEADER_BYTES = 5;
export const CONTROL_PEER_JOINED = 1;
export const CONTROL_PEER_LEFT = 2;

/** Close codes. 4401 (bad identity) is only ever sent by the endpoints, never by the relay. */
export const CLOSE = {
  unsupportedData: 1003,
  protocolError: 1002,
  policyViolation: 1008,
  tooBig: 1009,
  idleTimeout: 4408,
  roomFull: 4409,
  quotaExceeded: 4429,
} as const;

export const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;

export function otherRole(role: PeerRole): PeerRole {
  return role === "runner" ? "browser" : "runner";
}

export function parseRole(value: string | null): PeerRole | null {
  return value === "runner" || value === "browser" ? value : null;
}

export type EnvelopeCheck = "ok" | "too-short" | "wrong-role" | "bad-length";

/** Validates the header of a message sent by `sender`; never touches the payload. */
export function checkEnvelope(bytes: Uint8Array, sender: PeerRole): EnvelopeCheck {
  if (bytes.length < HEADER_BYTES) return "too-short";
  if (bytes[0] !== ROLE_BYTE[sender]) return "wrong-role";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(1) === bytes.length - HEADER_BYTES ? "ok" : "bad-length";
}

/** A relay-originated message: role byte 0, one payload byte. */
export function controlMessage(code: number): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + 1);
  new DataView(out.buffer).setUint32(1, 1);
  out[HEADER_BYTES] = code;
  return out;
}
