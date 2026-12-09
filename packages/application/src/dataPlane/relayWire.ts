/**
 * The only thing the relay understands: a 5-byte unencrypted envelope around an
 * opaque payload. `role byte (1) | payload length u32 big-endian (4) | payload`.
 *
 * The relay checks that the role byte matches the socket's role, that the
 * length matches the message, and that the message is not too big. It never
 * looks inside the payload, which is either a handshake message or an
 * AES-256-GCM frame (see `relayHandshake.ts` and `ptyFrames.ts`).
 */
export type RelayPeerRole = "runner" | "browser";

export const RELAY_ROLE_BYTE = { control: 0, runner: 1, browser: 2 } as const;
export const RELAY_ENVELOPE_HEADER_BYTES = 5;

/** Relay-originated control payloads (envelope role byte 0, one payload byte). */
export const RELAY_CONTROL = { peerJoined: 1, peerLeft: 2 } as const;

/** WebSocket close codes the relay and the endpoints use. */
export const RELAY_CLOSE_CODES = {
  /** Endpoint closes: the peer failed the identity or ticket check. */
  unauthorized: 4401,
  /** Relay closes: nothing crossed the room for the idle timeout. */
  idleTimeout: 4408,
  /** Relay closes: the room already has two peers, or that role is taken. */
  roomFull: 4409,
  /** Relay closes: the room's bandwidth bucket ran dry. */
  quotaExceeded: 4429,
} as const;

/** First byte of every envelope payload. */
export const RELAY_MESSAGE_KIND = {
  hello: 0x01,
  challenge: 0x02,
  auth: 0x03,
  data: 0x10,
} as const;

/** Room ids are base64url, 22 to 128 characters; the relay applies the same rule. */
export const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;

export function encodeRelayEnvelope(senderRole: RelayPeerRole, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(RELAY_ENVELOPE_HEADER_BYTES + payload.length);
  out[0] = RELAY_ROLE_BYTE[senderRole];
  new DataView(out.buffer).setUint32(1, payload.length);
  out.set(payload, RELAY_ENVELOPE_HEADER_BYTES);
  return out;
}

export type DecodedRelayEnvelope =
  | {
      readonly ok: true;
      /** `relay` for control messages the relay itself produced. */
      readonly sender: RelayPeerRole | "relay";
      readonly payload: Uint8Array;
    }
  | { readonly ok: false; readonly reason: "TOO_SHORT" | "BAD_ROLE" | "BAD_LENGTH" };

export function decodeRelayEnvelope(bytes: Uint8Array): DecodedRelayEnvelope {
  if (bytes.length < RELAY_ENVELOPE_HEADER_BYTES) return { ok: false, reason: "TOO_SHORT" };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const roleByte = view.getUint8(0);
  const sender =
    roleByte === RELAY_ROLE_BYTE.runner
      ? "runner"
      : roleByte === RELAY_ROLE_BYTE.browser
        ? "browser"
        : roleByte === RELAY_ROLE_BYTE.control
          ? "relay"
          : null;
  if (sender === null) return { ok: false, reason: "BAD_ROLE" };
  if (view.getUint32(1) !== bytes.length - RELAY_ENVELOPE_HEADER_BYTES) {
    return { ok: false, reason: "BAD_LENGTH" };
  }
  return { ok: true, sender, payload: bytes.subarray(RELAY_ENVELOPE_HEADER_BYTES) };
}

/** `wss://relay.example/rooms/<roomId>?role=runner`. `baseUrl` may be http(s) or ws(s). */
export function relayRoomUrl(baseUrl: string, roomId: string, role: RelayPeerRole): string {
  if (!ROOM_ID_PATTERN.test(roomId)) throw new RangeError("Invalid relay room id");
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/rooms/${roomId}`;
  url.search = `?role=${role}`;
  url.hash = "";
  return url.toString();
}
