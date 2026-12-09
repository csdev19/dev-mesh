import {
  MAX_FRAME_PAYLOAD_BYTES,
  RELAY_CLOSE_CODES,
  createInitiatorHandshake,
  encodeResizePayload,
  type HandshakeFailure,
  type InitiatorHandshake,
  type SecureChannel,
} from "@dev-mesh/application";
import type { AttachPlan } from "./attach";
import { orderRoutes, type AttachRoute } from "./route";
import type { Transport } from "./transport";

/**
 * The browser end of one terminal: opens a route, runs the end-to-end
 * handshake, then carries keystrokes and screen output as sealed frames. When
 * the pipe drops (Wi-Fi to 5G, a locked phone) it reconnects with a fresh
 * ticket and handshake; tmux kept the session, so re-attaching shows it again.
 *
 * Framework free on purpose: timers, sockets and the clock are injected.
 */

/** Stream id of the PTY inside the sealed-frame protocol (the handshake confirm uses 0). */
export const PTY_STREAM_ID = 1;
/** Stream id for keep-alive pings. */
export const CONTROL_STREAM_ID = 0;

export type ConnectionPhase =
  | "connecting"
  | "attached"
  | "reconnecting"
  | "ended"
  | "failed"
  | "detached";

export interface ConnectionState {
  readonly phase: ConnectionPhase;
  /** The route in use or being tried. */
  readonly route: AttachRoute["kind"] | null;
  /** Consecutive failed cycles since the last successful attach. */
  readonly attempt: number;
  /** Plain-words status for the status line. */
  readonly message: string;
  /** Epoch ms of the next automatic retry, while waiting to reconnect. */
  readonly nextRetryAt: number | undefined;
}

export interface Scheduler {
  now(): number;
  /** Runs `fn` once after `ms`; returns a canceller. */
  after(ms: number, fn: () => void): () => void;
  /** Runs `fn` every `ms`; returns a canceller. */
  every(ms: number, fn: () => void): () => void;
}

export const realScheduler: Scheduler = {
  now: () => Date.now(),
  after: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  every: (ms, fn) => {
    const timer = setInterval(fn, ms);
    return () => clearInterval(timer);
  },
};

export interface ConnectionTimeouts {
  /** Route 1: how long the Tailscale socket may take to open before falling back. */
  readonly directOpenMs: number;
  /** Route 2: how long to wait for the host to appear in the relay room. */
  readonly relayPeerMs: number;
  /** After the pipe is ready: how long the handshake may take. */
  readonly handshakeMs: number;
  readonly pingEveryMs: number;
  /** How long a failed Route 1 is skipped before being tried first again. */
  readonly directRetryAfterMs: number;
}

export const DEFAULT_TIMEOUTS: ConnectionTimeouts = {
  directOpenMs: 4_000,
  relayPeerMs: 10_000,
  handshakeMs: 10_000,
  pingEveryMs: 25_000,
  directRetryAfterMs: 60_000,
};

const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 10_000;
/** An attach must last this long before the backoff counter starts over. */
export const STABLE_ATTACH_MS = 30_000;
/** Minimum wait after the host said it is at its client limit (4503). */
export const BUSY_RETRY_MS = 15_000;
/** Minimum wait after the host rate limited this address (4429). */
export const RATE_LIMITED_RETRY_MS = 60_000;

/** Close codes the host itself sends after (or instead of) the handshake. */
export const HOST_CLOSE_CODES = {
  protocol: 4400,
  forbidden: 4403,
  notFound: 4404,
  rateLimited: 4429,
  busy: 4503,
} as const;

/** Close codes where reconnecting cannot help: the host will refuse again. */
const TERMINAL_CLOSE_MESSAGES: ReadonlyMap<number, string> = new Map([
  [HOST_CLOSE_CODES.forbidden, "This host's policy does not allow that session."],
  [HOST_CLOSE_CODES.protocol, "The host rejected this connection as a protocol error."],
  [HOST_CLOSE_CODES.notFound, "The session ended or no longer exists."],
]);

/** Close codes worth retrying, but only after a long wait. */
const SLOW_RETRY_CLOSES: ReadonlyMap<number, number> = new Map([
  [HOST_CLOSE_CODES.busy, BUSY_RETRY_MS],
  [HOST_CLOSE_CODES.rateLimited, RATE_LIMITED_RETRY_MS],
]);

/** Exponential backoff with +-25% jitter: ~0.5 s, 1 s, 2 s ... capped at ~10 s. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const exponential = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempt));
  return Math.round(exponential * (0.75 + random() * 0.5));
}

/** Handshake failures that retrying cannot fix: the host's identity is wrong. */
const FATAL_HANDSHAKE: ReadonlySet<HandshakeFailure> = new Set([
  "RUNNER_KEY_MISMATCH",
  "BAD_RUNNER_SIGNATURE",
]);

const HANDSHAKE_MESSAGE: Partial<Record<HandshakeFailure, string>> = {
  RUNNER_KEY_MISMATCH: "The host's identity does not match the key this workspace lists for it.",
  BAD_RUNNER_SIGNATURE: "The host could not prove its identity.",
};

export function describeClose(code: number, reason: string): string {
  const terminal = TERMINAL_CLOSE_MESSAGES.get(code);
  if (terminal !== undefined) return terminal;
  switch (code) {
    case RELAY_CLOSE_CODES.unauthorized:
      return "The host refused this device (unauthorized).";
    case RELAY_CLOSE_CODES.idleTimeout:
      return "The relay closed an idle connection.";
    case RELAY_CLOSE_CODES.roomFull:
      return "The relay room is busy; another terminal may still be attached.";
    // 4429 is shared: the relay's bandwidth bucket and the host's handshake rate limit.
    case HOST_CLOSE_CODES.rateLimited:
      return "A bandwidth or rate limit was reached; waiting before trying again.";
    case HOST_CLOSE_CODES.busy:
      return "This host is at its client limit.";
    default:
      return reason === "" ? "The connection dropped." : `The connection dropped (${reason}).`;
  }
}

type Lost =
  | { readonly kind: "ended" }
  | { readonly kind: "fatal"; readonly message: string }
  | { readonly kind: "transient"; readonly reason: string; readonly minDelayMs: number }
  | { readonly kind: "detached" };

type ConnectResult =
  | { readonly ok: true; readonly lost: Promise<Lost> }
  | {
      readonly ok: false;
      readonly fatal: boolean;
      readonly reason: string;
      readonly wasReady: boolean;
      /** The host asked for a long pause: wait at least this long, and do not try another route. */
      readonly minDelayMs: number;
    };

export interface TerminalConnectionDeps {
  readonly plan: AttachPlan;
  /** Candidate routes, Route 1 first. */
  readonly routes: readonly AttachRoute[];
  readonly createTransport: (route: AttachRoute, roomId: string, sessionName: string) => Transport;
  /** Screen bytes from the host, in order. */
  readonly onOutput: (bytes: Uint8Array) => void;
  readonly onState: (state: ConnectionState) => void;
  /** Called each time a (re)attach completes; `reconnect` is true after the first. */
  readonly onAttached?: ((info: { reconnect: boolean }) => void) | undefined;
  /** Terminal size to announce right after attaching. */
  readonly initialSize: () => { readonly cols: number; readonly rows: number };
  readonly scheduler?: Scheduler | undefined;
  readonly random?: (() => number) | undefined;
  readonly timeouts?: Partial<ConnectionTimeouts> | undefined;
}

export interface TerminalConnection {
  start(): void;
  /** Sends keystrokes; `false` (and nothing sent) while not attached. */
  send(bytes: Uint8Array): boolean;
  resize(cols: number, rows: number): void;
  /**
   * Skips the backoff wait and retries now. With `force`, also drops an
   * attached link that may be silently dead (after a network change).
   */
  reconnectNow(options?: { force?: boolean }): void;
  /** Closes the pipe and stops for good. The tmux session keeps running on the host. */
  detach(): void;
  readonly state: ConnectionState;
}

export function createTerminalConnection(deps: TerminalConnectionDeps): TerminalConnection {
  const sched = deps.scheduler ?? realScheduler;
  const random = deps.random ?? Math.random;
  const timeouts = { ...DEFAULT_TIMEOUTS, ...deps.timeouts };
  const { plan } = deps;

  let stopped = false;
  let started = false;
  let everAttached = false;
  let directUnreachableUntil = 0;
  let wake: (() => void) | null = null;
  /** Set once the current link is attached: the part of it the caller drives. */
  let active: {
    readonly send: (bytes: Uint8Array) => boolean;
    readonly resize: (cols: number, rows: number) => void;
  } | null = null;
  /** Tears down whatever link is being set up or is attached, wherever it is in its life. */
  let abortCurrent: ((reason: string) => void) | null = null;
  let state: ConnectionState = {
    phase: "connecting",
    route: null,
    attempt: 0,
    message: "Connecting…",
    nextRetryAt: undefined,
  };

  const set = (patch: Partial<ConnectionState>) => {
    state = { ...state, ...patch };
    deps.onState(state);
  };

  function connectRoute(route: AttachRoute): Promise<ConnectResult> {
    return new Promise<ConnectResult>((resolve) => {
      const transport = deps.createTransport(route, plan.roomId, plan.sessionName);
      let settled = false;
      let done = false;
      let ready = false;
      let handshake: InitiatorHandshake | null = null;
      let channel: SecureChannel | null = null;
      let cancelTimer: () => void = () => undefined;
      let cancelPing: () => void = () => undefined;
      let resolveLost: (lost: Lost) => void = () => undefined;
      const lost = new Promise<Lost>((r) => (resolveLost = r));
      let inbound: Promise<void> = Promise.resolve();
      let outbound: Promise<void> = Promise.resolve();

      const arm = (ms: number, reason: string) => {
        cancelTimer();
        cancelTimer = sched.after(ms, () => fail(reason));
      };

      function fail(reason: string, fatal = false, minDelayMs = 0) {
        if (done) return;
        done = true;
        cancelTimer();
        cancelPing();
        active = null;
        abortCurrent = null;
        if (!settled) {
          settled = true;
          resolve({ ok: false, fatal, reason, wasReady: ready, minDelayMs });
        } else {
          resolveLost(
            fatal ? { kind: "fatal", message: reason } : { kind: "transient", reason, minDelayMs },
          );
        }
        transport.close(1000, "closing");
      }

      function end(lostValue: Lost) {
        if (done) return;
        done = true;
        cancelPing();
        active = null;
        abortCurrent = null;
        resolveLost(lostValue);
        transport.close(1000, "closing");
      }

      const sealAndSend = (frame: Parameters<SecureChannel["seal"]>[0]): Promise<void> => {
        const run = outbound.then(async () => {
          if (done || channel === null) return;
          transport.send(await channel.seal(frame));
        });
        outbound = run.catch(() => undefined);
        return run;
      };

      const send = (bytes: Uint8Array): boolean => {
        if (done || channel === null) return false;
        for (let offset = 0; offset < bytes.length; offset += MAX_FRAME_PAYLOAD_BYTES) {
          void sealAndSend({
            channel: "pty",
            streamId: PTY_STREAM_ID,
            type: "data",
            payload: bytes.slice(offset, offset + MAX_FRAME_PAYLOAD_BYTES),
          }).catch(() => fail("Could not send to the host."));
        }
        return true;
      };

      const resize = (cols: number, rows: number) => {
        if (done || channel === null || cols < 1 || rows < 1) return;
        void sealAndSend({
          channel: "pty",
          streamId: PTY_STREAM_ID,
          type: "resize",
          payload: encodeResizePayload(cols, rows),
        }).catch(() => fail("Could not send to the host."));
      };

      async function startHandshake() {
        const ticket = await plan.mintTicket();
        if (ticket.error !== null) return fail(ticket.error.message, true);
        handshake = createInitiatorHandshake({
          roomId: plan.roomId,
          identity: plan.identity,
          expectedRunnerSignPublicKey: plan.expectedRunnerSignPublicKey,
          ticket: ticket.data,
        });
        transport.send(await handshake.start());
      }

      function onEstablished(opened: SecureChannel) {
        channel = opened;
        settled = true;
        cancelTimer();
        active = { send, resize };
        resolve({ ok: true, lost });
        cancelPing = sched.every(timeouts.pingEveryMs, () => {
          void sealAndSend({
            channel: "pty",
            streamId: CONTROL_STREAM_ID,
            type: "ping",
            payload: new Uint8Array(0),
          }).catch(() => undefined);
        });
        // The host only spawns the tmux attach after this `open` frame; it carries the
        // initial size, and later size changes use `resize`.
        const size = deps.initialSize();
        void sealAndSend({
          channel: "pty",
          streamId: PTY_STREAM_ID,
          type: "open",
          payload: encodeResizePayload(size.cols, size.rows),
        }).catch(() => fail("Could not send to the host."));
      }

      async function onPayload(payload: Uint8Array) {
        if (done) return;
        if (channel === null) {
          if (handshake === null) return fail("The host sent data before the handshake.");
          const step = await handshake.receive(payload);
          if (!step.ok) {
            return fail(
              HANDSHAKE_MESSAGE[step.reason] ?? "The secure handshake with the host failed.",
              FATAL_HANDSHAKE.has(step.reason),
            );
          }
          if (step.reply !== null) transport.send(step.reply);
          if (step.channel !== null) onEstablished(step.channel);
          return;
        }
        const opened = await channel.open(payload);
        if (!opened.ok) return fail("The secure channel failed; reconnecting.");
        const { frame } = opened;
        if (frame.channel !== "pty") return;
        if (frame.type === "data") deps.onOutput(frame.payload);
        else if (frame.type === "close") end({ kind: "ended" });
      }

      const guard = (work: () => Promise<void>) =>
        work().catch(() => fail("The secure handshake with the host failed."));

      active = null;
      abortCurrent = (reason) => fail(reason);
      transport.open({
        onReady() {
          ready = true;
          arm(timeouts.handshakeMs, "The host did not answer the secure handshake.");
          inbound = inbound.then(() => guard(startHandshake));
        },
        onPayload(payload) {
          inbound = inbound.then(() => guard(() => onPayload(payload)));
        },
        onClose(info) {
          fail(
            describeClose(info.code, info.reason),
            info.code === RELAY_CLOSE_CODES.unauthorized || TERMINAL_CLOSE_MESSAGES.has(info.code),
            SLOW_RETRY_CLOSES.get(info.code) ?? 0,
          );
        },
      });
      arm(
        route.kind === "tailscale_serve" ? timeouts.directOpenMs : timeouts.relayPeerMs,
        route.kind === "tailscale_serve"
          ? "The Tailscale route is not reachable from this device."
          : "The host did not join the relay.",
      );
    });
  }

  function waitBeforeRetry(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const cancel = sched.after(ms, () => {
        wake = null;
        resolve();
      });
      wake = () => {
        cancel();
        wake = null;
        resolve();
      };
    });
  }

  async function run() {
    let failures = 0;
    while (!stopped) {
      const reconnecting = everAttached || failures > 0;
      set({
        phase: reconnecting ? "reconnecting" : "connecting",
        attempt: failures,
        nextRetryAt: undefined,
        message: reconnecting ? "Reconnecting… the tmux session is still running." : "Connecting…",
      });
      const order = orderRoutes(deps.routes, {
        tailscaleReachable: sched.now() < directUnreachableUntil ? false : undefined,
      });
      if (order.length === 0) {
        set({ phase: "failed", message: "No route to this host is available." });
        return;
      }
      let attached: Extract<ConnectResult, { ok: true }> | null = null;
      let reason = "";
      let minDelayMs = 0;
      for (const route of order) {
        if (stopped) return;
        set({
          route: route.kind,
          message: reconnecting
            ? "Reconnecting… the tmux session is still running."
            : `Connecting over ${route.kind === "tailscale_serve" ? "Tailscale" : "the relay"}…`,
        });
        const result = await connectRoute(route);
        if (stopped) return;
        if (result.ok) {
          attached = result;
          break;
        }
        if (result.fatal) {
          set({ phase: "failed", message: result.reason, nextRetryAt: undefined });
          return;
        }
        if (route.kind === "tailscale_serve" && !result.wasReady) {
          directUnreachableUntil = sched.now() + timeouts.directRetryAfterMs;
        }
        reason = result.reason;
        minDelayMs = result.minDelayMs;
        // The host answered and asked for a pause: another route would only burn another ticket.
        if (minDelayMs > 0) break;
      }

      if (attached !== null) {
        const reconnect = everAttached;
        everAttached = true;
        const attachedAt = sched.now();
        set({ phase: "attached", attempt: failures, message: "Attached.", nextRetryAt: undefined });
        deps.onAttached?.({ reconnect });
        const lost = await attached.lost;
        if (stopped || lost.kind === "detached") return;
        if (lost.kind === "ended") {
          set({ phase: "ended", message: "The tmux session ended or was detached on the host." });
          return;
        }
        if (lost.kind === "fatal") {
          set({ phase: "failed", message: lost.message });
          return;
        }
        reason = lost.reason;
        minDelayMs = lost.minDelayMs;
        // A link that dropped right after attaching (a host rejecting after the handshake)
        // must not reset the backoff: only a stable attach does.
        failures = sched.now() - attachedAt >= STABLE_ATTACH_MS ? 0 : failures + 1;
      } else {
        failures += 1;
      }

      const delay = Math.max(backoffMs(failures, random), minDelayMs);
      set({
        phase: "reconnecting",
        attempt: failures,
        message: `${reason} Reconnecting… the tmux session is still running.`.trim(),
        nextRetryAt: sched.now() + delay,
      });
      await waitBeforeRetry(delay);
    }
  }

  return {
    start() {
      if (started) return;
      started = true;
      void run();
    },
    send: (bytes) => active?.send(bytes) ?? false,
    resize: (cols, rows) => active?.resize(cols, rows),
    reconnectNow(options = {}) {
      if (stopped) return;
      if (wake !== null) wake();
      else if (options.force === true && active !== null) abortCurrent?.("The network changed.");
    },
    detach() {
      if (stopped) return;
      stopped = true;
      wake?.();
      abortCurrent?.("detached");
      set({
        phase: "detached",
        message: "Detached. The tmux session keeps running.",
        nextRetryAt: undefined,
      });
    },
    get state() {
      return state;
    },
  };
}
