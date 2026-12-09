import {
  createNonceCache,
  createResponderHandshake,
  decodeResizePayload,
  type AttachTicketBody,
  type Frame,
  type ResponderHandshake,
  type SecureChannel,
} from "@dev-mesh/application";
import type { AttachRoute } from "../lib/dataPlane/route";
import type { Scheduler } from "../lib/dataPlane/terminalConnection";
import type { Transport, TransportHandlers } from "../lib/dataPlane/transport";

/** Lets pending promises (async crypto included) settle. */
export async function flush(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 3));
}

/** Polls until `condition` holds (real crypto takes real time), failing the test after `timeoutMs`. */
export async function until(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** A clock and timers the test drives by hand. */
export function createManualScheduler(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void; every: number | null }>();
  const scheduler: Scheduler = {
    now: () => now,
    after(ms, fn) {
      const id = nextId++;
      timers.set(id, { due: now + ms, fn, every: null });
      return () => void timers.delete(id);
    },
    every(ms, fn) {
      const id = nextId++;
      timers.set(id, { due: now + ms, fn, every: ms });
      return () => void timers.delete(id);
    },
  };
  return {
    scheduler,
    /** Moves the clock forward, firing timers in order and letting async work settle between them. */
    async advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.due <= target)
          .sort((a, b) => a[1].due - b[1].due)[0];
        if (due === undefined) break;
        const [id, timer] = due;
        now = Math.max(now, timer.due);
        if (timer.every === null) timers.delete(id);
        else timer.due = now + timer.every;
        timer.fn();
        await flush();
      }
      now = target;
      await flush();
    },
    pending: () => timers.size,
  };
}

export type RouteBehavior = "ok" | "refuse" | "hang";

export interface FakeRunnerOptions {
  readonly runnerSignPublicKey: string;
  readonly runnerSignPrivateKey: string;
  readonly owners: readonly { deviceId: string; signPublicKey: string; role: "owner" }[];
  readonly workspaceId: string;
  readonly targetDeviceId: string;
  readonly sessionName: string;
}

export interface RunnerLink {
  readonly route: AttachRoute["kind"];
  /** Frames the runner opened from the browser, in order. */
  readonly received: Frame[];
  readonly ticket: AttachTicketBody | null;
  closedByBrowser: { code: number | undefined; reason: string | undefined } | null;
  /** Handshake failure the runner saw, if any. */
  failure: string | null;
}

/**
 * An in-memory host built on the real `createResponderHandshake`: every
 * `Transport` it hands out speaks the real handshake and sealed frames, so the
 * browser side is exercised end to end without a socket. Data frames are echoed
 * back prefixed with `echo:`.
 */
export function createFakeRunner(options: FakeRunnerOptions, now: () => number = Date.now) {
  const nonces = createNonceCache();
  const behavior: Record<AttachRoute["kind"], RouteBehavior> = {
    tailscale_serve: "ok",
    e2ee_relay: "ok",
  };
  const links: RunnerLink[] = [];
  const live: Array<{
    link: RunnerLink;
    handlers: TransportHandlers | null;
    channel: SecureChannel | null;
    closed: boolean;
  }> = [];

  function createTransport(route: AttachRoute, roomId: string): Transport {
    const link: RunnerLink = {
      route: route.kind,
      received: [],
      ticket: null,
      closedByBrowser: null,
      failure: null,
    };
    const state = {
      link,
      handlers: null as TransportHandlers | null,
      channel: null as SecureChannel | null,
      closed: false,
    };
    links.push(link);
    live.push(state);
    let responder: ResponderHandshake = createResponderHandshake({
      roomId,
      identity: {
        signPrivateKey: options.runnerSignPrivateKey,
        signPublicKey: options.runnerSignPublicKey,
      },
      ownerPublicKeys: options.owners,
      expected: {
        workspaceId: options.workspaceId,
        targetDeviceId: options.targetDeviceId,
        purpose: "pty",
        name: options.sessionName,
      },
      seenNonces: nonces,
      nowMs: now,
    });
    let chain: Promise<void> = Promise.resolve();
    const deliver = (payload: Uint8Array) => state.handlers?.onPayload(payload);

    async function onBrowserPayload(payload: Uint8Array) {
      if (state.closed) return;
      if (state.channel === null) {
        const step = await responder.receive(payload);
        if (!step.ok) {
          link.failure = step.ticketReason ?? step.reason;
          state.closed = true;
          state.handlers?.onClose({ code: 4401, reason: "unauthorized", wasReady: true });
          return;
        }
        if (step.reply !== null) deliver(step.reply);
        if (step.channel !== null) {
          state.channel = step.channel;
          (link as { ticket: AttachTicketBody | null }).ticket = step.peer?.ticket ?? null;
        }
        return;
      }
      const opened = await state.channel.open(payload);
      if (!opened.ok) return;
      link.received.push(opened.frame);
      if (opened.frame.type === "data") {
        const reply = new Uint8Array([
          ...new TextEncoder().encode("echo:"),
          ...opened.frame.payload,
        ]);
        deliver(
          await state.channel.seal({ channel: "pty", streamId: 1, type: "data", payload: reply }),
        );
      }
    }

    return {
      kind: route.kind === "tailscale_serve" ? "direct" : "relay",
      open(handlers) {
        state.handlers = handlers;
        const mode = behavior[route.kind];
        queueMicrotask(() => {
          if (mode === "ok") handlers.onReady();
          else if (mode === "refuse") {
            state.closed = true;
            handlers.onClose({ code: 1006, reason: "", wasReady: false });
          }
        });
      },
      send(payload) {
        chain = chain.then(() => onBrowserPayload(payload)).catch(() => undefined);
      },
      close(code, reason) {
        if (state.closed) return;
        state.closed = true;
        link.closedByBrowser = { code, reason };
      },
    };
  }

  const current = () => live.filter((entry) => !entry.closed && entry.channel !== null).at(-1);

  return {
    createTransport,
    behavior,
    links,
    /** The host side drops the connection (network loss, tailscale down). */
    dropAll(code = 1006, reason = "") {
      for (const entry of live) {
        if (entry.closed) continue;
        entry.closed = true;
        entry.handlers?.onClose({ code, reason, wasReady: true });
      }
    },
    /** Screen output from tmux. */
    async output(text: string) {
      const entry = current();
      if (entry?.channel == null) throw new Error("no attached link");
      entry.handlers?.onPayload(
        await entry.channel.seal({
          channel: "pty",
          streamId: 1,
          type: "data",
          payload: new TextEncoder().encode(text),
        }),
      );
    },
    /** The tmux session ended on the host. */
    async endSession() {
      const entry = current();
      if (entry?.channel == null) throw new Error("no attached link");
      entry.handlers?.onPayload(
        await entry.channel.seal({
          channel: "pty",
          streamId: 1,
          type: "close",
          payload: new Uint8Array(0),
        }),
      );
    },
    resizes(link: RunnerLink = links.at(-1)!) {
      return link.received
        .filter((frame) => frame.type === "resize" || frame.type === "open")
        .map((frame) => decodeResizePayload(frame.payload));
    },
  };
}
