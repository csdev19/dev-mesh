import {
  RELAY_CLOSE_CODES,
  RELAY_CONTROL,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  relayRoomUrl,
} from "@dev-mesh/application";
import { sanitizeInline } from "../sanitize";
import { DATA_PLANE_CLOSE, type AttachConnection, type AttachHost } from "./attachHost";

/**
 * Route 2: the daemon connects OUT to the relay and keeps one runner seat per
 * advertised session, in the room `deriveRoomId(workspaceKey, deviceId, session)`.
 * When the browser takes the other seat the relay says so (`peer joined`) and the
 * runner answers the handshake as the responder; from then on it is the same
 * {@link AttachHost} code path as Route 1. No inbound port is opened.
 *
 * The relay cannot carry a close code from one peer to the other, so every
 * failure ends the same way here: the runner closes its own seat (the browser
 * sees `peer left` before any frame) and reconnects.
 */

export interface RelayConnection {
  send(bytes: Uint8Array): void;
  close(code: number, reason: string): void;
  bufferedAmount(): number;
}

export interface RelayCallbacks {
  onOpen(): void;
  onMessage(bytes: Uint8Array): void;
  /** The socket ended; `code` is the close code (1006 when the network dropped). */
  onClose(code: number): void;
}

export type RelayConnector = (url: string, callbacks: RelayCallbacks) => RelayConnection;

/** Production connector over the runtime's global `WebSocket` (Bun and Node 22+). */
export const webSocketConnector: RelayConnector = (url, callbacks) => {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  socket.addEventListener("open", () => callbacks.onOpen());
  socket.addEventListener("message", (event) => {
    if (event.data instanceof ArrayBuffer) callbacks.onMessage(new Uint8Array(event.data));
  });
  socket.addEventListener("close", (event) => callbacks.onClose(event.code));
  socket.addEventListener("error", () => undefined);
  return {
    send: (bytes) => socket.send(bytes),
    close: (code, reason) => socket.close(code, reason),
    bufferedAmount: () => socket.bufferedAmount,
  };
};

export interface RelayTuning {
  /** First reconnect delay; doubles per failed attempt (default 1 s). */
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Delay window after `4409` (seat held, usually our own stale seat), default 2-5 s. */
  readonly seatHeldMinMs?: number;
  readonly seatHeldSpreadMs?: number;
  /** Wait after the relay says the quota is exhausted (default 60 s). */
  readonly quotaDelayMs?: number;
  /** A connection that stayed up this long resets the backoff (default 30 s). */
  readonly stableAfterMs?: number;
  readonly random?: () => number;
  readonly now?: () => number;
}

export interface RelayClientOptions {
  readonly host: AttachHost;
  /** `https://` or `wss://` base URL from the policy. */
  readonly relayUrl: string;
  readonly connector: RelayConnector;
  readonly log: { info(line: string): void; warn(line: string): void };
  readonly tuning?: RelayTuning;
}

/**
 * The pointer Convex stores for a session: the relay BASE URL only. The room id
 * is derived from the workspace key (which Convex and guests never hold), so it
 * must never be published: anyone who learns it can take the browser seat of the
 * room and lock the real browser out.
 */
export function relayEndpointUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url.toString();
}

class RelaySeat {
  private connection: RelayConnection | null = null;
  private attach: AttachConnection | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private attempts = 0;
  private openedAt = 0;
  private sawPeer = false;
  /** Bumped on every connect so a late callback of an old socket is ignored. */
  private generation = 0;

  constructor(
    private readonly sessionName: string,
    private readonly roomUrl: string,
    private readonly options: RelayClientOptions,
  ) {}

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.attach?.dispose();
    this.attach = null;
    const connection = this.connection;
    this.connection = null;
    this.generation += 1;
    try {
      connection?.close(1000, "Stopping");
    } catch {
      // Already closed.
    }
  }

  private get tuning(): Required<RelayTuning> {
    const t = this.options.tuning ?? {};
    return {
      baseDelayMs: t.baseDelayMs ?? 1_000,
      maxDelayMs: t.maxDelayMs ?? 30_000,
      seatHeldMinMs: t.seatHeldMinMs ?? 2_000,
      seatHeldSpreadMs: t.seatHeldSpreadMs ?? 3_000,
      quotaDelayMs: t.quotaDelayMs ?? 60_000,
      stableAfterMs: t.stableAfterMs ?? 30_000,
      random: t.random ?? Math.random,
      now: t.now ?? Date.now,
    };
  }

  private connect(): void {
    if (this.stopped) return;
    this.generation += 1;
    const generation = this.generation;
    this.sawPeer = false;
    const live = () => !this.stopped && generation === this.generation;
    const connection = this.options.connector(this.roomUrl, {
      onOpen: () => {
        if (live()) this.openedAt = this.tuning.now();
      },
      onMessage: (bytes) => {
        if (live()) this.onMessage(bytes);
      },
      onClose: (code) => {
        if (live()) this.onClose(code);
      },
    });
    this.connection = connection;
  }

  private onMessage(bytes: Uint8Array): void {
    const envelope = decodeRelayEnvelope(bytes);
    if (!envelope.ok) return;
    if (envelope.sender === "relay") {
      const notice = envelope.payload[0];
      if (notice === RELAY_CONTROL.peerJoined) this.onPeerJoined();
      else if (notice === RELAY_CONTROL.peerLeft) this.onPeerLeft();
      return;
    }
    if (envelope.sender === "browser") this.attach?.payload(envelope.payload);
  }

  private onPeerJoined(): void {
    const connection = this.connection;
    if (connection === null) return;
    this.sawPeer = true;
    this.attach?.dispose();
    const { host } = this.options;
    const remote = `relay:${this.sessionName}`;
    if (host.isBlocked(remote)) {
      this.endSeat(DATA_PLANE_CLOSE.rateLimited, "Too many failed attempts");
      return;
    }
    this.attach = host.connect({
      sessionName: this.sessionName,
      remote,
      route: "e2ee_relay",
      io: {
        sendPayload: (payload) => connection.send(encodeRelayEnvelope("runner", payload)),
        // The relay forwards no close code to the browser: leave the room instead.
        close: (code, reason) => this.endSeat(code, reason),
        bufferedAmount: () => connection.bufferedAmount(),
      },
    });
  }

  private onPeerLeft(): void {
    this.attach?.dispose();
    this.attach = null;
  }

  /** Leaves the room and schedules a reconnect. A failed handshake backs off; anything else rejoins at once. */
  private endSeat(code: number, reason: string): void {
    const connection = this.connection;
    this.connection = null;
    this.attach = null;
    this.generation += 1;
    try {
      connection?.close(code, reason);
    } catch {
      // Already closed.
    }
    if (code === DATA_PLANE_CLOSE.rateLimited) {
      this.scheduleReconnect(this.tuning.quotaDelayMs);
      return;
    }
    this.attempts = code === DATA_PLANE_CLOSE.unauthorized ? this.attempts + 1 : 0;
    this.scheduleReconnect(this.backoff());
  }

  private onClose(code: number): void {
    this.attach?.dispose();
    this.attach = null;
    this.connection = null;
    const { random, now, stableAfterMs, seatHeldMinMs, seatHeldSpreadMs, quotaDelayMs } =
      this.tuning;
    const stable = this.openedAt > 0 && now() - this.openedAt >= stableAfterMs;
    if (stable || this.sawPeer) this.attempts = 0;
    this.openedAt = 0;
    if (code === RELAY_CLOSE_CODES.roomFull) {
      // The seat is held, often by our own connection from a moment ago: retry with jitter.
      this.attempts += 1;
      this.scheduleReconnect(seatHeldMinMs + random() * seatHeldSpreadMs);
    } else if (code === RELAY_CLOSE_CODES.quotaExceeded) {
      this.options.log.warn(
        `relay: bandwidth quota exhausted for "${sanitizeInline(this.sessionName)}"; waiting`,
      );
      this.scheduleReconnect(quotaDelayMs);
    } else if (code === RELAY_CLOSE_CODES.idleTimeout) {
      // Nothing crossed the room for the relay's idle timeout: just sit down again.
      this.attempts = 0;
      this.scheduleReconnect(0);
    } else {
      this.attempts += 1;
      this.scheduleReconnect(this.backoff());
    }
  }

  /** Exponential delay, jittered to 50-100%; none for the first attempt. */
  private backoff(): number {
    if (this.attempts === 0) return 0;
    const { baseDelayMs, maxDelayMs, random } = this.tuning;
    const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** (this.attempts - 1));
    return exponential * (0.5 + random() * 0.5);
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => this.connect(), delayMs);
  }
}

/** Keeps one seat per advertised session; `sync` adds and removes seats as sessions come and go. */
export class RelayClient {
  private readonly seats = new Map<string, RelaySeat>();

  constructor(private readonly options: RelayClientOptions) {}

  /** Opens seats for new sessions, closes seats of sessions that are gone. Returns each room's endpoint URL. */
  async sync(sessionNames: readonly string[]): Promise<ReadonlyMap<string, string>> {
    const wanted = new Set(sessionNames);
    for (const [name, seat] of this.seats) {
      if (!wanted.has(name)) {
        seat.stop();
        this.seats.delete(name);
      }
    }
    const endpoints = new Map<string, string>();
    for (const name of sessionNames) {
      const roomId = await this.options.host.roomId(name);
      endpoints.set(name, relayEndpointUrl(this.options.relayUrl));
      if (!this.seats.has(name)) {
        const seat = new RelaySeat(
          name,
          relayRoomUrl(this.options.relayUrl, roomId, "runner"),
          this.options,
        );
        this.seats.set(name, seat);
        seat.start();
      }
    }
    return endpoints;
  }

  get seatCount(): number {
    return this.seats.size;
  }

  stop(): void {
    for (const seat of this.seats.values()) seat.stop();
    this.seats.clear();
  }
}
