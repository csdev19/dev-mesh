import { RELAY_MESSAGE_KIND } from "./relayWire";

/**
 * Encrypted, ordered frames for multiplexed PTY and HTTP streams.
 *
 * Wire payload of one frame (after the relay envelope):
 *   `0x10 | seq u64 BE | AES-256-GCM(key[direction], iv = 0000 | seq, aad, inner)`
 *   inner = `channel u8 | type u8 | streamId u32 BE | payload`
 *   aad   = `"dev-mesh/relay-frame/v1" | 0 | roomId | 0 | direction byte | seq u64 BE`
 *
 * Each direction has its own key, the IV is a counter (never random), and the
 * receiver accepts exactly the next sequence number, so a relay can neither
 * forge, replay, reorder, drop nor reflect frames without the endpoints
 * noticing. Channel, type and stream id are encrypted; only the length leaks.
 * A receiver that sees any error is dead on purpose: close the socket.
 */
export type FrameChannel = "pty" | "http";
export type FrameType = "data" | "resize" | "open" | "close" | "ping";
export type FrameRole = "initiator" | "responder";

export interface Frame {
  readonly channel: FrameChannel;
  /** u32; one multiplexed stream (a PTY, one HTTP exchange). */
  readonly streamId: number;
  readonly type: FrameType;
  readonly payload: Uint8Array;
}

export interface OpenedFrame extends Frame {
  readonly seq: number;
}

/** Largest `payload` a frame may carry; senders chunk bigger writes. */
export const MAX_FRAME_PAYLOAD_BYTES = 32 * 1024;

const CHANNEL_BYTE: Record<FrameChannel, number> = { pty: 1, http: 2 };
const TYPE_BYTE: Record<FrameType, number> = { data: 1, resize: 2, open: 3, close: 4, ping: 5 };
const CHANNEL_BY_BYTE = new Map(
  Object.entries(CHANNEL_BYTE).map(([k, v]) => [v, k as FrameChannel]),
);
const TYPE_BY_BYTE = new Map(Object.entries(TYPE_BYTE).map(([k, v]) => [v, k as FrameType]));

const SEQ_BYTES = 8;
const INNER_HEADER_BYTES = 6;
const TAG_BYTES = 16;
/** kind byte + seq + inner header + GCM tag: what a frame adds to its payload. */
export const FRAME_OVERHEAD_BYTES = 1 + SEQ_BYTES + INNER_HEADER_BYTES + TAG_BYTES;
/** Largest envelope payload a frame can produce. */
export const MAX_FRAME_WIRE_BYTES = MAX_FRAME_PAYLOAD_BYTES + FRAME_OVERHEAD_BYTES;

const AAD_DOMAIN = "dev-mesh/relay-frame/v1";

function directionByte(direction: FrameRole): number {
  return direction === "initiator" ? 1 : 2;
}

function writeSeq(view: DataView, offset: number, seq: number): void {
  view.setUint32(offset, Math.floor(seq / 2 ** 32));
  view.setUint32(offset + 4, seq >>> 0);
}

function readSeq(view: DataView, offset: number): number | null {
  const high = view.getUint32(offset);
  // Beyond 2^53 the number would lose precision; no honest sender gets there.
  if (high > 0x1fffff) return null;
  return high * 2 ** 32 + view.getUint32(offset + 4);
}

function ivFor(seq: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  writeSeq(new DataView(iv.buffer), 4, seq);
  return iv;
}

function aadFor(roomId: string, sender: FrameRole, seq: number): Uint8Array<ArrayBuffer> {
  const prefix = new TextEncoder().encode(`${AAD_DOMAIN}\0${roomId}\0`);
  const out = new Uint8Array(prefix.length + 1 + SEQ_BYTES);
  out.set(prefix, 0);
  out[prefix.length] = directionByte(sender);
  writeSeq(new DataView(out.buffer), prefix.length + 1, seq);
  return out;
}

export type OpenFailure =
  | "MALFORMED"
  | "TOO_LARGE"
  | "REPLAY"
  | "OUT_OF_ORDER"
  | "DECRYPT_FAILED"
  | "BAD_FRAME"
  | "CHANNEL_CLOSED";

export type OpenFrameResult =
  | { readonly ok: true; readonly frame: OpenedFrame }
  | { readonly ok: false; readonly reason: OpenFailure };

export class FrameSendError extends Error {
  constructor(readonly code: "PAYLOAD_TOO_LARGE" | "BAD_STREAM_ID" | "SEQUENCE_EXHAUSTED") {
    super(code);
    this.name = "FrameSendError";
  }
}

/** One end of an established session: seals what it sends, opens what it receives. */
export interface SecureChannel {
  readonly roomId: string;
  readonly role: FrameRole;
  /** Encrypts one frame into an envelope payload. Calls are serialised, so seq order is wire order. */
  seal(frame: Frame): Promise<Uint8Array>;
  /** Decrypts one envelope payload. After the first error every later call fails closed. */
  open(payload: Uint8Array): Promise<OpenFrameResult>;
}

export interface SecureChannelInput {
  readonly roomId: string;
  readonly role: FrameRole;
  /** AES-256-GCM key for frames this end sends. */
  readonly sendKey: CryptoKey;
  /** AES-256-GCM key for frames this end receives (the peer's send key). */
  readonly receiveKey: CryptoKey;
  /** Sequence number of the first frame to send; defaults to 0. */
  readonly firstSendSeq?: number | undefined;
  /** Sequence number expected on the first frame received; defaults to 0. */
  readonly firstReceiveSeq?: number | undefined;
}

export function createSecureChannel(input: SecureChannelInput): SecureChannel {
  const { roomId, role } = input;
  const peer: FrameRole = role === "initiator" ? "responder" : "initiator";
  let sendSeq = input.firstSendSeq ?? 0;
  let expectedSeq = input.firstReceiveSeq ?? 0;
  let dead = false;
  let sendChain: Promise<unknown> = Promise.resolve();
  let openChain: Promise<unknown> = Promise.resolve();

  async function sealNow(frame: Frame, seq: number): Promise<Uint8Array> {
    const inner = new Uint8Array(INNER_HEADER_BYTES + frame.payload.length);
    const innerView = new DataView(inner.buffer);
    inner[0] = CHANNEL_BYTE[frame.channel];
    inner[1] = TYPE_BYTE[frame.type];
    innerView.setUint32(2, frame.streamId);
    inner.set(frame.payload, INNER_HEADER_BYTES);
    const sealed = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: ivFor(seq),
          additionalData: aadFor(roomId, role, seq),
          tagLength: 128,
        },
        input.sendKey,
        inner,
      ),
    );
    const out = new Uint8Array(1 + SEQ_BYTES + sealed.length);
    out[0] = RELAY_MESSAGE_KIND.data;
    writeSeq(new DataView(out.buffer), 1, seq);
    out.set(sealed, 1 + SEQ_BYTES);
    return out;
  }

  function seal(frame: Frame): Promise<Uint8Array> {
    if (frame.payload.length > MAX_FRAME_PAYLOAD_BYTES) {
      return Promise.reject(new FrameSendError("PAYLOAD_TOO_LARGE"));
    }
    if (!Number.isInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > 0xffffffff) {
      return Promise.reject(new FrameSendError("BAD_STREAM_ID"));
    }
    if (sendSeq >= Number.MAX_SAFE_INTEGER) {
      return Promise.reject(new FrameSendError("SEQUENCE_EXHAUSTED"));
    }
    const seq = sendSeq;
    sendSeq += 1;
    const run = sendChain.then(() => sealNow(frame, seq));
    sendChain = run.catch(() => undefined);
    return run;
  }

  async function openNow(payload: Uint8Array): Promise<OpenFrameResult> {
    const fail = (reason: OpenFailure): OpenFrameResult => {
      dead = true;
      return { ok: false, reason };
    };
    if (dead) return { ok: false, reason: "CHANNEL_CLOSED" };
    if (payload.length > MAX_FRAME_WIRE_BYTES) return fail("TOO_LARGE");
    if (payload.length < 1 + SEQ_BYTES + INNER_HEADER_BYTES + TAG_BYTES) return fail("MALFORMED");
    if (payload[0] !== RELAY_MESSAGE_KIND.data) return fail("MALFORMED");
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const seq = readSeq(view, 1);
    if (seq === null) return fail("MALFORMED");
    if (seq < expectedSeq) return fail("REPLAY");
    if (seq > expectedSeq) return fail("OUT_OF_ORDER");
    let inner: Uint8Array;
    try {
      inner = new Uint8Array(
        await globalThis.crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: ivFor(seq),
            additionalData: aadFor(roomId, peer, seq),
            tagLength: 128,
          },
          input.receiveKey,
          payload.subarray(1 + SEQ_BYTES),
        ),
      );
    } catch {
      return fail("DECRYPT_FAILED");
    }
    const channel = CHANNEL_BY_BYTE.get(inner[0] ?? -1);
    const type = TYPE_BY_BYTE.get(inner[1] ?? -1);
    if (channel === undefined || type === undefined) return fail("BAD_FRAME");
    expectedSeq = seq + 1;
    const innerView = new DataView(inner.buffer, inner.byteOffset, inner.byteLength);
    return {
      ok: true,
      frame: {
        channel,
        type,
        streamId: innerView.getUint32(2),
        seq,
        payload: inner.slice(INNER_HEADER_BYTES),
      },
    };
  }

  function open(payload: Uint8Array): Promise<OpenFrameResult> {
    const run = openChain.then(() => openNow(payload));
    openChain = run.catch(() => undefined);
    return run;
  }

  return { roomId, role, seal, open };
}

/** Terminal size payload for a `resize` frame: `cols u16 | rows u16`, big-endian. */
export function encodeResizePayload(cols: number, rows: number): Uint8Array {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) {
    throw new RangeError("cols and rows must be positive integers");
  }
  if (cols > 0xffff || rows > 0xffff) throw new RangeError("cols and rows must fit in u16");
  const out = new Uint8Array(4);
  const view = new DataView(out.buffer);
  view.setUint16(0, cols);
  view.setUint16(2, rows);
  return out;
}

export function decodeResizePayload(payload: Uint8Array): { cols: number; rows: number } | null {
  if (payload.length !== 4) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const cols = view.getUint16(0);
  const rows = view.getUint16(2);
  return cols === 0 || rows === 0 ? null : { cols, rows };
}
