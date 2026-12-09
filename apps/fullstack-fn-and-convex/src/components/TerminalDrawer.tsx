import { useEffect, useRef, useState } from "react";
import * as stylex from "@stylexjs/stylex";
import type { AppResult } from "@dev-mesh/application";
import { tokens } from "@dev-mesh/tokens/tokens.stylex";
import { Badge, Button } from "@dev-mesh/web-ui";
import type { AttachPlan } from "@/lib/dataPlane/attach";
import type { AttachRoute } from "@/lib/dataPlane/route";
import {
  createTerminalConnection,
  type ConnectionState,
  type Scheduler,
  type TerminalConnection,
} from "@/lib/dataPlane/terminalConnection";
import type { Transport } from "@/lib/dataPlane/transport";
import type { HostKeyTrust } from "@/lib/services/deviceActions";
import {
  applyKeyboardInput,
  INITIAL_ACCESSORY_STATE,
  pressAccessoryKey,
  type AccessoryKey,
  type AccessoryState,
} from "@/lib/terminal/accessoryKeys";
import type { SurfaceLoader, TerminalSurface } from "@/lib/terminal/surface";
import { loadXtermSurface } from "@/lib/terminal/xtermSurface";
import type { SessionHostGroup, SessionRowView } from "@/lib/views/sessions";
import { TerminalAccessoryBar } from "./TerminalAccessoryBar";

const styles = stylex.create({
  overlay: {
    position: "fixed",
    top: 0,
    left: 0,
    width: "100%",
    zIndex: 50,
    display: "flex",
    flexDirection: "column",
    backgroundColor: "var(--background)",
    color: "var(--foreground)",
  },
  header: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: tokens.space2,
    paddingInline: tokens.space3,
    paddingBlock: tokens.space2,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: "var(--border)",
    flexShrink: 0,
  },
  title: {
    margin: 0,
    minWidth: 0,
    flexGrow: 1,
    fontFamily: tokens.fontMono,
    fontSize: tokens.fontSizeBody,
    fontWeight: tokens.fontWeightSemibold,
    overflowWrap: "anywhere",
  },
  status: {
    margin: 0,
    paddingInline: tokens.space3,
    paddingBlock: tokens.space1,
    fontSize: tokens.fontSizeCaption,
    color: "var(--muted-foreground)",
    flexShrink: 0,
  },
  fingerprint: {
    fontFamily: tokens.fontMono,
    fontSize: tokens.fontSizeCaption,
    color: "var(--muted-foreground)",
  },
  banner: {
    margin: 0,
    paddingInline: tokens.space3,
    paddingBlock: tokens.space2,
    fontSize: tokens.fontSizeCaption,
    backgroundColor: "var(--muted)",
    color: "var(--foreground)",
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: "var(--border)",
    flexShrink: 0,
    overflowWrap: "anywhere",
  },
  statusWarn: { color: "var(--foreground)", backgroundColor: "var(--muted)" },
  screen: {
    flexGrow: 1,
    minHeight: 0,
    minWidth: 0,
    padding: tokens.space1,
    overflow: "hidden",
    backgroundColor: "#000",
  },
});

export interface TerminalTarget {
  readonly group: SessionHostGroup;
  readonly session: SessionRowView;
}

export interface TerminalDrawerProps {
  /** The session to attach to; `null` keeps the drawer closed. */
  readonly target: TerminalTarget | null;
  /** Builds the attach plan; refuses a guest or runner. */
  readonly attach: (
    target: TerminalTarget,
  ) => Promise<AppResult<AttachPlan & { readonly hostKey?: HostKeyTrust | undefined }>>;
  readonly createTransport: (route: AttachRoute, roomId: string, sessionName: string) => Transport;
  /** Defaults to the xterm.js binding (loaded on demand, client only). */
  readonly loadSurface?: SurfaceLoader | undefined;
  readonly scheduler?: Scheduler | undefined;
  readonly onClose: () => void;
}

const TRANSPORT_BADGE = { tailscale_serve: "Tailscale", e2ee_relay: "Relay" } as const;

/** Long enough away that the socket is probably dead after coming back. */
const HIDDEN_RECONNECT_MS = 15_000;

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** Follows the visual viewport so the soft keyboard shrinks the drawer instead of covering it. */
function useViewportHeight(active: boolean): string {
  const [height, setHeight] = useState("100dvh");
  useEffect(() => {
    if (!active) return;
    const viewport = window.visualViewport;
    if (viewport === null || viewport === undefined) return;
    const update = () => setHeight(`${Math.round(viewport.height)}px`);
    update();
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, [active]);
  return height;
}

const encoder = new TextEncoder();

/**
 * Full-height terminal drawer. A hand-rolled modal rather than the Sheet: a Sheet
 * closes on Escape, and Escape must reach the terminal (vim, tmux copy mode).
 * Leaving is always the explicit Detach button.
 *
 * Terminal output is only ever handed to xterm.js; nothing from the host is put
 * in the DOM as markup. The status line is app-authored text.
 */
export function TerminalDrawer(props: TerminalDrawerProps) {
  const { target } = props;
  const height = useViewportHeight(target !== null);
  if (target === null) return null;
  return (
    <OpenDrawer
      key={`${target.group.deviceId}/${target.session.tmuxName}`}
      {...props}
      target={target}
      height={height}
    />
  );
}

function OpenDrawer({
  target,
  attach,
  createTransport,
  loadSurface = loadXtermSurface,
  scheduler,
  onClose,
  height,
}: TerminalDrawerProps & { readonly target: TerminalTarget; readonly height: string }) {
  const screenRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<TerminalSurface | null>(null);
  const connectionRef = useRef<TerminalConnection | null>(null);
  const accessoryRef = useRef<AccessoryState>(INITIAL_ACCESSORY_STATE);
  const hiddenAtRef = useRef<number | null>(null);
  const [ctrl, setCtrl] = useState(false);
  const [state, setState] = useState<ConnectionState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [hostKey, setHostKey] = useState<HostKeyTrust | null>(null);

  const setAccessory = (next: AccessoryState) => {
    accessoryRef.current = next;
    setCtrl(next.ctrl);
  };

  useEffect(() => {
    const container = screenRef.current;
    if (container === null) return;
    let disposed = false;
    let surface: TerminalSurface | null = null;
    let connection: TerminalConnection | null = null;

    const send = (text: string) => {
      connection?.send(encoder.encode(text));
    };

    void (async () => {
      try {
        surface = await loadSurface(container, { reducedMotion: prefersReducedMotion() });
      } catch {
        if (!disposed) setFailure("The terminal could not be loaded in this browser.");
        return;
      }
      if (disposed) {
        surface.dispose();
        return;
      }
      surfaceRef.current = surface;
      const plan = await attach(target);
      if (disposed) return;
      if (plan.error !== null) {
        setFailure(plan.error.message);
        return;
      }
      const live = surface;
      const pending = plan.data.hostKey;
      if (pending !== undefined) setHostKey(pending);
      connection = createTerminalConnection({
        plan: plan.data,
        routes: target.session.routes,
        createTransport,
        scheduler,
        initialSize: () => live.fit(),
        onOutput: (bytes) => live.write(bytes),
        onState: (next) => {
          if (!disposed) setState(next);
        },
        onAttached: ({ reconnect }) => {
          // The handshake proved the host holds the key the fingerprint was shown for.
          void pending?.commit().catch(() => undefined);
          // tmux repaints the whole screen on attach: start from a clean one.
          if (reconnect) live.reset();
          live.focus();
        },
      });
      connectionRef.current = connection;
      live.onInput((data) => {
        const pressed = applyKeyboardInput(accessoryRef.current, data);
        if (pressed.state !== accessoryRef.current) setAccessory(pressed.state);
        if (pressed.send !== null) send(pressed.send);
      });
      live.onBinary((data) => {
        connection?.send(Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff));
      });
      live.onResize(({ cols, rows }) => connection?.resize(cols, rows));
      connection.start();
    })();

    return () => {
      disposed = true;
      connection?.detach();
      connectionRef.current = null;
      surface?.dispose();
      surfaceRef.current = null;
    };
    // The drawer is keyed by session: these inputs never change for one instance.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const refit = () => surfaceRef.current?.fit();
    refit();
    const onOnline = () => connectionRef.current?.reconnectNow({ force: true });
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = Date.now();
        return;
      }
      const hiddenAt = hiddenAtRef.current;
      hiddenAtRef.current = null;
      if (hiddenAt !== null && Date.now() - hiddenAt > HIDDEN_RECONNECT_MS) {
        connectionRef.current?.reconnectNow({ force: true });
      }
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("resize", refit);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("resize", refit);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    surfaceRef.current?.fit();
  }, [height]);

  const onKey = (key: AccessoryKey) => {
    const surface = surfaceRef.current;
    const pressed = pressAccessoryKey(
      accessoryRef.current,
      key,
      surface?.applicationCursorKeys() ?? false,
    );
    setAccessory(pressed.state);
    if (pressed.send !== null) connectionRef.current?.send(encoder.encode(pressed.send));
    surface?.focus();
  };

  const onPaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text !== "") surfaceRef.current?.paste(text);
    } catch {
      setFailure("Clipboard access was blocked. Paste with the keyboard instead.");
    }
    surfaceRef.current?.focus();
  };

  const detach = () => {
    connectionRef.current?.detach();
    onClose();
  };

  const phase = state?.phase ?? "connecting";
  const attached = phase === "attached";
  const message = failure ?? state?.message ?? "Connecting…";
  const stopped = phase === "failed" || phase === "ended";
  const route = state?.route ?? target.session.routes[0]?.kind ?? target.session.transport;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Terminal ${target.session.tmuxName} on ${target.group.hostName}`}
      style={{ height }}
      {...stylex.props(styles.overlay)}
    >
      <div {...stylex.props(styles.header)}>
        <h2 {...stylex.props(styles.title)}>
          {target.session.tmuxName} <span>on {target.group.hostName}</span>
        </h2>
        {hostKey !== null && (
          <span data-testid="host-fingerprint" {...stylex.props(styles.fingerprint)}>
            Host key {hostKey.fingerprint}
          </span>
        )}
        <Badge variant="secondary">{TRANSPORT_BADGE[route]}</Badge>
        {(phase === "reconnecting" || phase === "failed") && (
          <Button size="sm" variant="outline" onClick={() => connectionRef.current?.reconnectNow()}>
            Reconnect now
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={detach}>
          Detach
        </Button>
      </div>
      {hostKey?.firstUse === true && (
        <p role="note" data-testid="first-use-banner" {...stylex.props(styles.banner)}>
          First connection to this host — verify the fingerprint matches{" "}
          <code>dev-mesh devices</code> on that machine: <code>{hostKey.fingerprint}</code>
        </p>
      )}
      <p
        role="status"
        aria-live="polite"
        {...stylex.props(styles.status, !attached && styles.statusWarn)}
      >
        {message}
        {stopped ? " Detach to leave." : ""}
      </p>
      <div ref={screenRef} data-testid="terminal-screen" {...stylex.props(styles.screen)} />
      <TerminalAccessoryBar ctrl={ctrl} disabled={!attached} onKey={onKey} onPaste={onPaste} />
    </div>
  );
}
