import { RELAY_CONTROL, decodeRelayEnvelope, encodeRelayEnvelope } from "@dev-mesh/application";

/**
 * The only layer that knows how bytes reach the host. Everything above it
 * (handshake, sealed frames, reconnects) sees `Transport`: a pipe of opaque
 * payloads that tells it when the initiator may speak.
 *
 * - `DirectWsTransport` (Route 1): the Tailscale WebSocket carries the same
 *   relay envelope as Route 2 (the host's bridge speaks one wire format on both
 *   routes); "ready" is the socket opening, since no relay announces the peer.
 * - `RelayTransport` (Route 2): every payload travels in the relay's 5-byte
 *   envelope; "ready" is the relay's `peer-joined` control message, because the
 *   hello is only useful once the runner is in the room.
 */
export interface TransportClose {
  readonly code: number;
  readonly reason: string;
  /** True when `onReady` had fired: the failure is after the pipe was usable. */
  readonly wasReady: boolean;
}

export interface TransportHandlers {
  /** The initiator may send its first message now. Fires at most once. */
  onReady(): void;
  /** One handshake message or sealed frame from the host. */
  onPayload(payload: Uint8Array): void;
  /** The pipe is gone (peer left, socket closed or errored). Fires exactly once. */
  onClose(info: TransportClose): void;
}

export interface Transport {
  readonly kind: "direct" | "relay";
  open(handlers: TransportHandlers): void;
  send(payload: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** The slice of `WebSocket` the transports use, so tests can pass a fake. */
export interface SocketLike {
  binaryType: string;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type SocketFactory = (url: string) => SocketLike;

/** The browser WebSocket; the URL must already be `wss:` (routes validate this). */
export const browserSocketFactory: SocketFactory = (url) => new WebSocket(url) as SocketLike;

export const CLOSE_NORMAL = 1000;
export const CLOSE_GOING_AWAY = 1001;
export const CLOSE_PROTOCOL_ERROR = 1002;
export const CLOSE_ABNORMAL = 1006;
/** Reported when the relay says the runner left the room. */
export const PEER_LEFT_REASON = "peer-left";

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

interface Pipe {
  readonly socket: SocketLike;
  readonly handlers: TransportHandlers;
  isReady(): boolean;
  markReady(): void;
  /** Closes the socket (best effort) and reports the close once. */
  finish(info: { code: number; reason: string }): void;
}

/** Shared socket plumbing: single `onClose`, binary frames only, errors become closes. */
function openPipe(
  url: string,
  factory: SocketFactory,
  handlers: TransportHandlers,
  onOpen: (pipe: Pipe) => void,
  onBytes: (pipe: Pipe, bytes: Uint8Array) => void,
): Pipe {
  const socket = factory(url);
  socket.binaryType = "arraybuffer";
  let ready = false;
  let finished = false;
  const pipe: Pipe = {
    socket,
    handlers,
    isReady: () => ready,
    markReady: () => {
      if (ready || finished) return;
      ready = true;
      handlers.onReady();
    },
    finish: ({ code, reason }) => {
      if (finished) return;
      finished = true;
      try {
        socket.close(code === CLOSE_ABNORMAL ? CLOSE_NORMAL : code, reason.slice(0, 120));
      } catch {
        // Already closed.
      }
      handlers.onClose({ code, reason, wasReady: ready });
    },
  };
  socket.onopen = () => onOpen(pipe);
  socket.onmessage = (event) => {
    if (finished) return;
    const bytes = toBytes(event.data);
    // A text frame is never part of this protocol.
    if (bytes === null) return pipe.finish({ code: CLOSE_PROTOCOL_ERROR, reason: "text frame" });
    onBytes(pipe, bytes);
  };
  socket.onerror = () => undefined;
  socket.onclose = (event) => {
    if (finished) return;
    finished = true;
    handlers.onClose({ code: event.code, reason: event.reason, wasReady: ready });
  };
  return pipe;
}

/** Route 1: the same envelope as the relay, but "ready" is the socket opening (no relay control messages). */
export function createDirectWsTransport(url: string, factory: SocketFactory): Transport {
  let pipe: Pipe | null = null;
  return {
    kind: "direct",
    open(handlers) {
      pipe = openPipe(
        url,
        factory,
        handlers,
        (p) => p.markReady(),
        (p, bytes) => {
          const decoded = decodeRelayEnvelope(bytes);
          if (!decoded.ok) return p.finish({ code: CLOSE_PROTOCOL_ERROR, reason: "bad envelope" });
          // Only the runner's frames matter; anything else is a reflection or noise.
          if (decoded.sender === "runner") p.handlers.onPayload(decoded.payload);
        },
      );
    },
    send(payload) {
      pipe?.socket.send(encodeRelayEnvelope("browser", payload));
    },
    close(code = CLOSE_NORMAL, reason = "") {
      pipe?.finish({ code, reason });
    },
  };
}

/** Route 2: every payload rides in a relay envelope with the browser's role byte. */
export function createRelayTransport(url: string, factory: SocketFactory): Transport {
  let pipe: Pipe | null = null;
  return {
    kind: "relay",
    open(handlers) {
      pipe = openPipe(
        url,
        factory,
        handlers,
        () => undefined,
        (p, bytes) => {
          const decoded = decodeRelayEnvelope(bytes);
          if (!decoded.ok) return p.finish({ code: CLOSE_PROTOCOL_ERROR, reason: "bad envelope" });
          if (decoded.sender === "relay") {
            const control = decoded.payload[0];
            if (control === RELAY_CONTROL.peerJoined) p.markReady();
            else if (control === RELAY_CONTROL.peerLeft) {
              p.finish({ code: CLOSE_GOING_AWAY, reason: PEER_LEFT_REASON });
            }
            return;
          }
          // Only the runner's frames matter; anything marked as the browser is a reflection.
          if (decoded.sender === "runner" && p.isReady()) p.handlers.onPayload(decoded.payload);
        },
      );
    },
    send(payload) {
      pipe?.socket.send(encodeRelayEnvelope("browser", payload));
    },
    close(code = CLOSE_NORMAL, reason = "") {
      pipe?.finish({ code, reason });
    },
  };
}
