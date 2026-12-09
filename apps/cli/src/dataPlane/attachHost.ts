import {
  MAX_FRAME_PAYLOAD_BYTES,
  createResponderHandshake,
  decodeRelayEnvelope,
  decodeResizePayload,
  deriveRoomId,
  encodeRelayEnvelope,
  type ActionSignerKey,
  type Frame,
  type HandshakePeer,
  type NonceCache,
  type ResponderHandshake,
  type SecureChannel,
} from "@dev-mesh/application";
import { sanitizeInline } from "../sanitize";
import { isSessionAllowed, type DataPlanePolicy } from "./policy";
import {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  clampSize,
  ptyEnvironment,
  type PtyFactory,
  type PtyProcess,
} from "./pty";
import { isValidTmuxName } from "./tmuxDiscovery";

/** Close codes of the data plane; 4401 is the one the verification matrix names. */
export const DATA_PLANE_CLOSE = {
  normal: 1000,
  internalError: 1011,
  slowConsumer: 1013,
  /** No valid attach ticket, unknown owner, bad signature, replay, wrong target: all look the same. */
  unauthorized: 4401,
  /** Authenticated, but this host's policy does not allow the session. */
  forbidden: 4403,
  notFound: 4404,
  /** The client broke the frame protocol. */
  protocol: 4400,
  /** Too many failed handshakes from one address. */
  rateLimited: 4429,
  /** `maxAttachedClients` reached. */
  busy: 4503,
} as const;

/** All PTY traffic uses this stream id of the `pty` channel. */
export const PTY_STREAM_ID = 1;

/** Socket-level view of one connected client; the Bun server and the tests both implement it. */
export interface DataSocket {
  /** Peer address, used only to rate limit failed handshakes. */
  readonly remoteAddress: string;
  send(bytes: Uint8Array): void;
  close(code: number, reason: string): void;
  /** Bytes queued and not yet written to the network. */
  bufferedAmount(): number;
}

export interface SocketHandler {
  message(bytes: Uint8Array): void;
  closed(): void;
}

export interface DataPlaneLogger {
  info(line: string): void;
  warn(line: string): void;
}

export interface AttachHostDeps {
  /** This runner: ids, its Ed25519 key and the workspace key (for room ids). */
  readonly identity: {
    readonly workspaceId: string;
    readonly deviceId: string;
    readonly signPrivateKey: string;
    readonly signPublicKey: string;
    readonly workspaceKey: string;
  };
  /** The owner keys pinned through the SAS; the control plane can only remove one. */
  readonly ownerKeys: () => readonly ActionSignerKey[];
  /** Persisted replay memory of attach ticket nonces. */
  readonly nonces: NonceCache;
  /** The current `dataPlane` section of the host policy. */
  readonly policy: () => DataPlanePolicy;
  readonly now: () => number;
  readonly ptyFactory: PtyFactory;
  readonly sessionExists: (name: string) => Promise<boolean>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: DataPlaneLogger;
  /** Defaults to `tmux` on PATH. */
  readonly tmuxBinary?: string;
  /** Time a client has to finish the handshake (default 10 s). */
  readonly handshakeTimeoutMs?: number;
  /** Time an authenticated client has to send `open` (default 10 s). */
  readonly openTimeoutMs?: number;
  /** Failed handshakes per address within the window before it is refused (default 5 in 60 s). */
  readonly authFailureLimit?: number;
  readonly authFailureWindowMs?: number;
  /** Unauthenticated handshakes in flight per remote key (default 4). */
  readonly maxPendingPerRemote?: number;
  /** Authenticated attach attempts per issuer device within the window (default 10 per 60 s). */
  readonly attachRateLimit?: number;
  readonly attachRateWindowMs?: number;
  /** How often a live connection is re-authorized against the current policy and owner keys (default 30 s). */
  readonly reauthIntervalMs?: number;
}

const MAX_HANDSHAKE_BYTES = 16 * 1024;
const MAX_PENDING_HANDSHAKES = 16;
const MAX_PENDING_PER_REMOTE = 4;
const DEFAULT_ATTACH_RATE_LIMIT = 10;
const DEFAULT_ATTACH_RATE_WINDOW_MS = 60_000;
const DEFAULT_REAUTH_INTERVAL_MS = 30_000;
/** The control stream: keepalive pings travel on it, nothing else is accepted there. */
const CONTROL_STREAM_ID = 0;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const MAX_PING_BYTES = 64;

type Route = "tailscale_serve" | "e2ee_relay";

export interface ConnectionIo {
  /** Sends one envelope payload (the adapter adds the relay envelope). */
  sendPayload(payload: Uint8Array): void;
  close(code: number, reason: string): void;
  bufferedAmount(): number;
}

/**
 * Everything both routes share: authentication (the E2EE handshake with the
 * attach ticket inside it), the policy and slot checks, and the PTY bridge
 * proper. The runner is always the RESPONDER; the browser is the initiator.
 */
export class AttachHost {
  private attached = 0;
  private pending = 0;
  private readonly pendingByRemote = new Map<string, number>();
  private readonly failures = new Map<string, number[]>();
  private readonly attaches = new Map<string, number[]>();
  private readonly rooms = new Map<string, Promise<string>>();
  private readonly live = new Set<AttachConnection>();

  constructor(readonly deps: AttachHostDeps) {}

  get attachedClients(): number {
    return this.attached;
  }

  /** Route 1 entry point: a browser connected to the local WebSocket server. */
  acceptSocket(socket: DataSocket, sessionName: string | null): SocketHandler {
    const refuse = (code: number, reason: string): SocketHandler => {
      socket.close(code, reason);
      return { message: () => undefined, closed: () => undefined };
    };
    if (this.isBlocked(socket.remoteAddress)) {
      return refuse(DATA_PLANE_CLOSE.rateLimited, "Too many failed attempts");
    }
    if (sessionName === null || !isValidTmuxName(sessionName)) {
      return refuse(DATA_PLANE_CLOSE.unauthorized, "Unauthorized");
    }
    if (this.pending >= MAX_PENDING_HANDSHAKES || this.isRemoteSaturated(socket.remoteAddress)) {
      return refuse(DATA_PLANE_CLOSE.rateLimited, "Busy");
    }
    const connection = this.connect({
      sessionName,
      remote: socket.remoteAddress,
      route: "tailscale_serve",
      io: {
        sendPayload: (payload) => socket.send(encodeRelayEnvelope("runner", payload)),
        close: (code, reason) => socket.close(code, reason),
        bufferedAmount: () => socket.bufferedAmount(),
      },
    });
    return {
      message: (bytes) => {
        const envelope = decodeRelayEnvelope(bytes);
        if (!envelope.ok || envelope.sender !== "browser") {
          connection.fail(DATA_PLANE_CLOSE.unauthorized, "Unauthorized", "bad envelope");
          return;
        }
        connection.payload(envelope.payload);
      },
      closed: () => connection.dispose(),
    };
  }

  /** Route 2 entry point: a fresh peer joined a relay room for `sessionName`. */
  connect(input: {
    readonly sessionName: string;
    readonly remote: string;
    readonly route: Route;
    readonly io: ConnectionIo;
  }): AttachConnection {
    const connection = new AttachConnection(this, input);
    connection.start();
    return connection;
  }

  roomId(sessionName: string): Promise<string> {
    let room = this.rooms.get(sessionName);
    if (room === undefined) {
      room = deriveRoomId(
        this.deps.identity.workspaceKey,
        this.deps.identity.deviceId,
        sessionName,
        "pty",
      );
      this.rooms.set(sessionName, room);
    }
    return room;
  }

  /** @internal */
  claimPending(remote: string): void {
    this.pending += 1;
    this.pendingByRemote.set(remote, (this.pendingByRemote.get(remote) ?? 0) + 1);
  }
  /** @internal */
  releasePending(remote: string): void {
    this.pending = Math.max(0, this.pending - 1);
    const left = (this.pendingByRemote.get(remote) ?? 0) - 1;
    if (left > 0) this.pendingByRemote.set(remote, left);
    else this.pendingByRemote.delete(remote);
  }

  /** One remote may hold only a few unauthenticated handshakes, so it cannot starve the global cap. */
  isRemoteSaturated(remote: string): boolean {
    return (this.pendingByRemote.get(remote) ?? 0) >= this.maxPendingPerRemote;
  }

  private get maxPendingPerRemote(): number {
    return this.deps.maxPendingPerRemote ?? MAX_PENDING_PER_REMOTE;
  }

  /**
   * Counts one authenticated attach attempt of `issuer` and says whether it is
   * over the limit. Called by the nonce gate, i.e. after the ticket verified
   * and before its nonce is consumed, so a limited attempt costs no nonce.
   * @internal
   */
  attachRateExceeded(issuer: string): boolean {
    const now = this.deps.now();
    const window = this.deps.attachRateWindowMs ?? DEFAULT_ATTACH_RATE_WINDOW_MS;
    const limit = this.deps.attachRateLimit ?? DEFAULT_ATTACH_RATE_LIMIT;
    const recent = (this.attaches.get(issuer) ?? []).filter((at) => now - at < window);
    if (recent.length >= limit) {
      this.attaches.set(issuer, recent);
      return true;
    }
    recent.push(now);
    this.attaches.set(issuer, recent);
    if (this.attaches.size > 1_000) {
      for (const [device, times] of this.attaches) {
        if (times.every((at) => now - at >= window)) this.attaches.delete(device);
      }
    }
    return false;
  }

  /** @internal */
  track(connection: AttachConnection, tracked: boolean): void {
    if (tracked) this.live.add(connection);
    else this.live.delete(connection);
  }

  /**
   * Re-authorizes every live connection now against the CURRENT policy and the
   * pinned owner keys. The timer of each connection calls the same check.
   */
  reauthorize(): void {
    for (const connection of this.live) connection.recheck();
  }
  /** @internal */
  claimSlot(): boolean {
    if (this.attached >= this.deps.policy().maxAttachedClients) return false;
    this.attached += 1;
    return true;
  }
  /** @internal */
  releaseSlot(): void {
    this.attached = Math.max(0, this.attached - 1);
  }

  /** @internal */
  recordAuthFailure(remote: string): void {
    const now = this.deps.now();
    const window = this.deps.authFailureWindowMs ?? 60_000;
    const recent = (this.failures.get(remote) ?? []).filter((at) => now - at < window);
    recent.push(now);
    this.failures.set(remote, recent);
    if (this.failures.size > 1_000) {
      for (const [address, times] of this.failures) {
        if (times.every((at) => now - at >= window)) this.failures.delete(address);
      }
    }
  }

  isBlocked(remote: string): boolean {
    const now = this.deps.now();
    const window = this.deps.authFailureWindowMs ?? 60_000;
    const limit = this.deps.authFailureLimit ?? 5;
    const recent = (this.failures.get(remote) ?? []).filter((at) => now - at < window);
    return recent.length >= limit;
  }
}

type State = "handshake" | "ready" | "attached" | "closed";

export class AttachConnection {
  private state: State = "handshake";
  private handshake: ResponderHandshake | null = null;
  private channel: SecureChannel | null = null;
  private pty: PtyProcess | null = null;
  private holdsSlot = false;
  private holdsPending = false;
  private peer: HandshakePeer | null = null;
  private reauthTimer: ReturnType<typeof setInterval> | undefined;
  /** Set by the nonce gate when the issuer is over its attach rate. */
  private rateLimited = false;
  private chain: Promise<void> = Promise.resolve();
  private outbound: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly host: AttachHost,
    private readonly input: {
      readonly sessionName: string;
      readonly remote: string;
      readonly route: Route;
      readonly io: ConnectionIo;
    },
  ) {}

  get isClosed(): boolean {
    return this.state === "closed";
  }

  start(): void {
    this.host.claimPending(this.input.remote);
    this.holdsPending = true;
    this.armTimer(this.host.deps.handshakeTimeoutMs ?? 10_000, () =>
      this.fail(DATA_PLANE_CLOSE.unauthorized, "Unauthorized", "handshake timeout"),
    );
  }

  /** One envelope payload from the peer. Handled strictly in arrival order. */
  payload(payload: Uint8Array): void {
    if (this.state === "closed") return;
    this.chain = this.chain
      .then(() => this.handle(payload))
      .catch(() => this.fail(DATA_PLANE_CLOSE.internalError, "Error", "internal error"));
  }

  /**
   * Closes the connection toward the peer and tears everything down.
   * `why` is for the local log only; the peer sees `reason`.
   */
  fail(code: number, reason: string, why: string): void {
    if (this.state === "closed") return;
    if (code === DATA_PLANE_CLOSE.unauthorized && this.state === "handshake") {
      this.host.recordAuthFailure(this.input.remote);
    }
    const line = `data plane: closed a ${this.input.route} connection to "${this.input.sessionName}" (${sanitizeInline(why)}, ${String(code)})`;
    if (code === DATA_PLANE_CLOSE.normal) this.host.deps.log.info(line);
    else this.host.deps.log.warn(line);
    try {
      this.input.io.close(code, reason);
    } finally {
      this.dispose();
    }
  }

  /** The socket went away (peer left, network drop): detach tmux, keep the session. */
  dispose(): void {
    if (this.state === "closed") return;
    const wasAttached = this.state === "attached";
    this.state = "closed";
    this.clearTimer();
    this.stopReauth();
    if (this.holdsPending) {
      this.holdsPending = false;
      this.host.releasePending(this.input.remote);
    }
    if (this.holdsSlot) {
      this.holdsSlot = false;
      this.host.releaseSlot();
    }
    // Kills only the `tmux attach-session` client; the tmux server and session keep running.
    this.pty?.kill();
    this.pty = null;
    if (wasAttached) {
      this.host.deps.log.info(
        `data plane: detached from "${this.input.sessionName}" (the tmux session keeps running)`,
      );
    }
  }

  // -- state machine ----------------------------------------------------------

  private async handle(payload: Uint8Array): Promise<void> {
    if (this.state === "handshake") return this.handleHandshake(payload);
    if (this.state === "closed" || this.channel === null) return;
    const opened = await this.channel.open(payload);
    // The state can change while the frame is being opened.
    if ((this.state as State) === "closed") return;
    if (!opened.ok) {
      this.fail(DATA_PLANE_CLOSE.protocol, "Bad frame", `frame rejected: ${opened.reason}`);
      return;
    }
    await this.handleFrame(opened.frame);
  }

  private async handleHandshake(payload: Uint8Array): Promise<void> {
    if (payload.length > MAX_HANDSHAKE_BYTES) {
      this.fail(DATA_PLANE_CLOSE.unauthorized, "Unauthorized", "oversized handshake message");
      return;
    }
    const { deps } = this.host;
    if (this.handshake === null) {
      const roomId = await this.host.roomId(this.input.sessionName);
      this.handshake = createResponderHandshake({
        roomId,
        identity: {
          signPrivateKey: deps.identity.signPrivateKey,
          signPublicKey: deps.identity.signPublicKey,
        },
        ownerPublicKeys: deps.ownerKeys(),
        expected: {
          workspaceId: deps.identity.workspaceId,
          targetDeviceId: deps.identity.deviceId,
          purpose: "pty",
          name: this.input.sessionName,
        },
        seenNonces: this.nonceGate(deps.nonces),
        nowMs: deps.now,
      });
    }
    const step = await this.handshake.receive(payload);
    if (this.state !== "handshake") return;
    if (!step.ok) {
      if (this.rateLimited) {
        this.fail(DATA_PLANE_CLOSE.rateLimited, "Too many attaches", "attach rate limit");
        return;
      }
      const detail = step.ticketReason !== undefined ? `/${step.ticketReason}` : "";
      this.fail(DATA_PLANE_CLOSE.unauthorized, "Unauthorized", `handshake ${step.reason}${detail}`);
      return;
    }
    if (step.reply !== null) this.input.io.sendPayload(step.reply);
    if (step.channel === null) return;

    // Authenticated: an owner holding a fresh single-use ticket for exactly this session.
    this.channel = step.channel;
    this.peer = step.peer;
    this.handshake = null;
    this.clearTimer();
    this.holdsPending = false;
    this.host.releasePending(this.input.remote);
    const policy = deps.policy();
    if (!isSessionAllowed(policy, this.input.sessionName)) {
      this.fail(DATA_PLANE_CLOSE.forbidden, "Session not allowed", "not in the policy allowlist");
      return;
    }
    if (!this.host.claimSlot()) {
      this.fail(DATA_PLANE_CLOSE.busy, "Too many attached clients", "maxAttachedClients reached");
      return;
    }
    this.holdsSlot = true;
    this.state = "ready";
    this.startReauth();
    this.armTimer(deps.openTimeoutMs ?? 10_000, () =>
      this.fail(DATA_PLANE_CLOSE.protocol, "No open frame", "no open frame"),
    );
  }

  private async handleFrame(frame: Frame): Promise<void> {
    if (frame.channel !== "pty") {
      this.fail(DATA_PLANE_CLOSE.protocol, "Unsupported stream", "frame on an unknown channel");
      return;
    }
    // The browser's keepalive travels on the control stream; the pong goes back on the same stream.
    if (frame.type === "ping" && frame.streamId === CONTROL_STREAM_ID) {
      if (frame.payload.length <= MAX_PING_BYTES) this.emit({ ...frame, payload: frame.payload });
      return;
    }
    if (frame.streamId !== PTY_STREAM_ID) {
      this.fail(DATA_PLANE_CLOSE.protocol, "Unsupported stream", "frame on an unknown stream");
      return;
    }
    switch (frame.type) {
      case "open":
        if (this.state !== "ready") {
          this.fail(DATA_PLANE_CLOSE.protocol, "Already open", "duplicate open");
          return;
        }
        await this.attach(frame.payload);
        return;
      case "data":
        if (this.state === "attached") this.pty?.write(frame.payload);
        return;
      case "resize": {
        if (this.state !== "attached") return;
        const size = decodeResizePayload(frame.payload);
        if (size === null) {
          this.fail(DATA_PLANE_CLOSE.protocol, "Bad resize", "malformed resize");
          return;
        }
        const bounded = clampSize(size.cols, size.rows);
        this.pty?.resize(bounded.cols, bounded.rows);
        return;
      }
      case "ping":
        if (frame.payload.length <= MAX_PING_BYTES) this.emit({ ...frame, payload: frame.payload });
        return;
      case "close":
        this.fail(DATA_PLANE_CLOSE.normal, "Closed", "client closed the stream");
        return;
    }
  }

  private async attach(openPayload: Uint8Array): Promise<void> {
    this.clearTimer();
    const { deps } = this.host;
    const requested = decodeResizePayload(openPayload);
    const size = clampSize(requested?.cols ?? DEFAULT_COLS, requested?.rows ?? DEFAULT_ROWS);
    // Re-check at the last moment: the policy file may have changed while the browser sat idle.
    if (!isSessionAllowed(deps.policy(), this.input.sessionName)) {
      this.fail(DATA_PLANE_CLOSE.forbidden, "Session not allowed", "policy changed");
      return;
    }
    if (!(await deps.sessionExists(this.input.sessionName))) {
      this.emit({
        channel: "pty",
        streamId: PTY_STREAM_ID,
        type: "close",
        payload: new TextEncoder().encode("not-found"),
      });
      this.fail(DATA_PLANE_CLOSE.notFound, "No such session", "tmux session not found");
      return;
    }
    if (this.state !== "ready") return;
    try {
      this.pty = deps.ptyFactory(
        {
          file: deps.tmuxBinary ?? "tmux",
          // `=` makes tmux match the name exactly instead of by prefix.
          args: ["attach-session", "-t", `=${this.input.sessionName}`],
          cols: size.cols,
          rows: size.rows,
          env: ptyEnvironment(deps.env),
        },
        {
          onData: (data) => this.onPtyData(data),
          onExit: (code) => this.onPtyExit(code),
        },
      );
    } catch {
      this.fail(DATA_PLANE_CLOSE.internalError, "PTY unavailable", "could not start the PTY");
      return;
    }
    this.state = "attached";
    deps.log.info(
      `data plane: attached a ${this.input.route} client to "${this.input.sessionName}" (${String(size.cols)}x${String(size.rows)})`,
    );
    // Acknowledge: the browser may now show the terminal.
    this.emit({
      channel: "pty",
      streamId: PTY_STREAM_ID,
      type: "open",
      payload: new Uint8Array(0),
    });
  }

  private onPtyData(data: Uint8Array): void {
    if (this.state !== "attached") return;
    if (this.input.io.bufferedAmount() > MAX_BUFFERED_BYTES) {
      this.fail(DATA_PLANE_CLOSE.slowConsumer, "Too slow", "client cannot keep up");
      return;
    }
    for (let at = 0; at < data.length; at += MAX_FRAME_PAYLOAD_BYTES) {
      this.emit({
        channel: "pty",
        streamId: PTY_STREAM_ID,
        type: "data",
        payload: data.subarray(at, at + MAX_FRAME_PAYLOAD_BYTES),
      });
    }
  }

  private onPtyExit(code: number | null): void {
    if (this.state !== "attached") return;
    // The tmux client ended (the user detached, or the session was killed).
    this.pty = null;
    this.emit({
      channel: "pty",
      streamId: PTY_STREAM_ID,
      type: "close",
      payload: new TextEncoder().encode(code === 0 ? "exit" : "exit-error"),
    });
    this.outbound = this.outbound.then(() =>
      this.fail(DATA_PLANE_CLOSE.normal, "Session ended", "tmux client exited"),
    );
  }

  /** Seals and sends one frame; frames leave strictly in the order they were emitted. */
  private emit(frame: Frame): void {
    const channel = this.channel;
    if (channel === null || this.state === "closed") return;
    this.outbound = this.outbound
      .then(async () => {
        if (this.state === "closed") return;
        this.input.io.sendPayload(await channel.seal(frame));
      })
      .catch(() => this.fail(DATA_PLANE_CLOSE.internalError, "Error", "could not send a frame"));
  }

  /**
   * Wraps the shared nonce store for ONE handshake. The ticket verifier calls
   * `add` only after every other check passed, so this is the place to apply
   * the per-issuer attach rate: a limited attempt returns `full` (the handshake
   * fails closed) WITHOUT consuming or persisting a nonce.
   */
  private nonceGate(inner: NonceCache): NonceCache {
    return {
      has: (nonce, nowMs) => inner.has(nonce, nowMs),
      add: (nonce, nowMs) => {
        const issuer = nonce.split(":", 1)[0] ?? "";
        if (this.host.attachRateExceeded(issuer)) {
          this.rateLimited = true;
          return "full";
        }
        return inner.add(nonce, nowMs);
      },
    };
  }

  private startReauth(): void {
    this.stopReauth();
    this.host.track(this, true);
    const every = this.host.deps.reauthIntervalMs ?? DEFAULT_REAUTH_INTERVAL_MS;
    this.reauthTimer = setInterval(() => this.recheck(), every);
    // A pending recheck must never keep the daemon alive.
    (this.reauthTimer as { unref?: () => void }).unref?.();
  }

  private stopReauth(): void {
    if (this.reauthTimer !== undefined) clearInterval(this.reauthTimer);
    this.reauthTimer = undefined;
    this.host.track(this, false);
  }

  /**
   * Authorization is not a one-time event. While a client holds a slot, the
   * session must still be allowed by the CURRENT local policy (re-read every
   * time, so `enabled`/`allowPty` turning false counts) and the owner who
   * attached must still be a pinned owner with the same key. Otherwise the
   * connection is closed with 4403 and the tmux attach client is killed.
   */
  recheck(): void {
    if (this.state !== "ready" && this.state !== "attached") return;
    const { deps } = this.host;
    if (!isSessionAllowed(deps.policy(), this.input.sessionName)) {
      this.fail(DATA_PLANE_CLOSE.forbidden, "Session not allowed", "policy no longer allows it");
      return;
    }
    const peer = this.peer;
    const stillOwner =
      peer !== null &&
      peer.deviceId !== undefined &&
      deps
        .ownerKeys()
        .some(
          (key) =>
            key.deviceId === peer.deviceId &&
            key.role === "owner" &&
            key.revokedAt === undefined &&
            key.signPublicKey === peer.signPublicKey,
        );
    if (!stillOwner) {
      this.fail(DATA_PLANE_CLOSE.forbidden, "Not authorized", "owner key no longer pinned");
    }
  }

  private armTimer(ms: number, onFire: () => void): void {
    this.clearTimer();
    this.timer = setTimeout(onFire, ms);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
