import {
  CLOSE,
  CONTROL_PEER_JOINED,
  CONTROL_PEER_LEFT,
  checkEnvelope,
  controlMessage,
  otherRole,
  parseRole,
  type PeerRole,
} from "./envelope";
import { createTokenBucket, type TokenBucket } from "./tokenBucket";
import type { RelayLimits, RoomSocket, RoomState } from "./types";

const LAST_ACTIVITY_KEY = "lastActivityMs";
const UPGRADE_REQUIRED = 426;

export interface RoomDeps {
  readonly limits: RelayLimits;
  readonly now?: () => number;
  /** Test seam; the default is the Workers `WebSocketPair`. */
  readonly createSocketPair?: () => { client: unknown; server: RoomSocket };
  /** Test seam; the default is `new Response(null, { status: 101, webSocket })`. */
  readonly upgradeResponse?: (client: unknown) => Response;
}

function defaultSocketPair(): { client: unknown; server: RoomSocket } {
  const Pair = (globalThis as unknown as { WebSocketPair: new () => Record<number, unknown> })
    .WebSocketPair;
  const pair = new Pair();
  return { client: pair[0], server: pair[1] as RoomSocket };
}

function defaultUpgradeResponse(client: unknown): Response {
  return new Response(null, { status: 101, webSocket: client } as ResponseInit);
}

function asBytes(message: string | ArrayBuffer | ArrayBufferView): Uint8Array | null {
  if (typeof message === "string") return null;
  if (ArrayBuffer.isView(message)) {
    return new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
  }
  return new Uint8Array(message);
}

function safeClose(socket: RoomSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closed.
  }
}

function safeSend(socket: RoomSocket, data: ArrayBuffer | ArrayBufferView): void {
  try {
    socket.send(data);
  } catch {
    // The peer went away; its close event cleans up.
  }
}

/** A close code a handler may echo back: the reserved ones (1005, 1006, 1015) are not allowed. */
function echoableCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
}

/**
 * One relay room: at most one `runner` and one `browser` socket. It checks the 5-byte envelope,
 * enforces the size, bandwidth and idle limits, and copies every other byte from one socket to
 * the other. It holds no key, no session state and no copy of any message, and it never logs.
 * Uses the hibernation API: roles live in socket attachments, so an evicted room recovers.
 */
export class RelayRoom {
  private readonly bucket: TokenBucket;
  private readonly now: () => number;
  private lastActivityMs = 0;
  private lastPersistedMs = 0;

  constructor(
    private readonly state: RoomState,
    private readonly deps: RoomDeps,
  ) {
    this.now = deps.now ?? Date.now;
    // A fresh bucket after hibernation is deliberate: a room evicted from memory had no traffic
    // for seconds, so it is at most a few seconds of extra credit.
    this.bucket = createTokenBucket(deps.limits.maxBytesPerMinute, this.now());
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: UPGRADE_REQUIRED });
    }
    const role = parseRole(new URL(request.url).searchParams.get("role"));
    if (role === null) return new Response("role must be runner or browser", { status: 400 });

    const { client, server } = (this.deps.createSocketPair ?? defaultSocketPair)();
    const upgrade = this.deps.upgradeResponse ?? defaultUpgradeResponse;

    const occupied =
      this.state.getWebSockets().length >= 2 || this.state.getWebSockets(role).length > 0;
    if (occupied) {
      // A rejected upgrade shows browsers no close code, so accept and close with 4409.
      server.accept();
      safeClose(server, CLOSE.roomFull, "Room is full");
      return upgrade(client);
    }

    this.state.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role });
    await this.touch(true);
    if ((await this.state.storage.getAlarm()) === null) {
      await this.state.storage.setAlarm(this.now() + this.deps.limits.idleTimeoutMs);
    }

    const peer = this.state.getWebSockets(otherRole(role))[0];
    if (peer !== undefined) {
      safeSend(peer, controlMessage(CONTROL_PEER_JOINED));
      safeSend(server, controlMessage(CONTROL_PEER_JOINED));
    }
    return upgrade(client);
  }

  async webSocketMessage(socket: RoomSocket, message: string | ArrayBuffer): Promise<void> {
    const role = this.roleOf(socket);
    if (role === null) return safeClose(socket, CLOSE.policyViolation, "Unknown peer");
    const bytes = asBytes(message);
    if (bytes === null) return safeClose(socket, CLOSE.unsupportedData, "Binary frames only");
    if (bytes.length > this.deps.limits.maxFrameBytes) {
      return safeClose(socket, CLOSE.tooBig, "Frame too large");
    }
    const check = checkEnvelope(bytes, role);
    if (check === "wrong-role") return safeClose(socket, CLOSE.policyViolation, "Wrong role");
    if (check !== "ok") return safeClose(socket, CLOSE.protocolError, "Bad envelope");
    if (!this.bucket.take(bytes.length, this.now())) {
      return safeClose(socket, CLOSE.quotaExceeded, "Room bandwidth quota exceeded");
    }
    await this.touch(false);
    const peer = this.state.getWebSockets(otherRole(role))[0];
    // Dropped when nobody listens: the endpoints learn of their peer from the control messages.
    if (peer !== undefined) safeSend(peer, bytes);
  }

  async webSocketClose(socket: RoomSocket, code: number): Promise<void> {
    safeClose(socket, echoableCode(code), "");
    await this.afterDeparture(socket);
  }

  async webSocketError(socket: RoomSocket): Promise<void> {
    safeClose(socket, 1011, "");
    await this.afterDeparture(socket);
  }

  /** Idle timeout: closes every socket when no frame crossed the room for the whole window. */
  async alarm(): Promise<void> {
    const sockets = this.state.getWebSockets();
    if (sockets.length === 0) return;
    const stored = (await this.state.storage.get<number>(LAST_ACTIVITY_KEY)) ?? 0;
    const deadline = Math.max(this.lastActivityMs, stored) + this.deps.limits.idleTimeoutMs;
    if (this.now() >= deadline) {
      for (const socket of sockets) safeClose(socket, CLOSE.idleTimeout, "Idle timeout");
      return;
    }
    await this.state.storage.setAlarm(deadline);
  }

  private roleOf(socket: RoomSocket): PeerRole | null {
    const attachment = socket.deserializeAttachment() as { role?: unknown } | null;
    return parseRole(typeof attachment?.role === "string" ? attachment.role : null);
  }

  private async afterDeparture(socket: RoomSocket): Promise<void> {
    const remaining = this.state.getWebSockets().filter((candidate) => candidate !== socket);
    for (const peer of remaining) safeSend(peer, controlMessage(CONTROL_PEER_LEFT));
    if (remaining.length === 0) await this.state.storage.deleteAlarm();
  }

  /**
   * Records activity in memory on every frame and in storage at most once per quarter of the idle
   * window, so a busy room costs no storage writes yet a hibernated room still knows how stale it is.
   */
  private async touch(force: boolean): Promise<void> {
    const now = this.now();
    this.lastActivityMs = now;
    if (force || now - this.lastPersistedMs >= this.deps.limits.idleTimeoutMs / 4) {
      this.lastPersistedMs = now;
      await this.state.storage.put(LAST_ACTIVITY_KEY, now);
    }
  }
}
