/**
 * The PTY seam. The bridge never touches a pseudo-terminal directly: it asks a
 * {@link PtyFactory} for a process, so tests inject a fake and production uses
 * Bun's native PTY (`Bun.spawn` with the `terminal` option, Bun >= 1.3.5), which
 * needs no native addon and no `postinstall`.
 */

export const MIN_COLS = 20;
export const MAX_COLS = 400;
export const MIN_ROWS = 5;
export const MAX_ROWS = 200;
export const DEFAULT_COLS = 80;
export const DEFAULT_ROWS = 24;

/** Clamps a size a browser asked for into the bounds a terminal may have. */
export function clampSize(cols: number, rows: number): { cols: number; rows: number } {
  const bound = (value: number, min: number, max: number) =>
    Math.min(Math.max(Math.trunc(Number.isFinite(value) ? value : min), min), max);
  return { cols: bound(cols, MIN_COLS, MAX_COLS), rows: bound(rows, MIN_ROWS, MAX_ROWS) };
}

export interface PtySpec {
  readonly file: string;
  /** Passed as an argument array; there is no shell. */
  readonly args: readonly string[];
  readonly cols: number;
  readonly rows: number;
  /** The complete environment of the child; nothing else is inherited. */
  readonly env: Readonly<Record<string, string>>;
}

export interface PtyHandlers {
  onData(data: Uint8Array): void;
  /** Called once, when the process is gone. `null` when it was killed by a signal. */
  onExit(code: number | null): void;
}

export interface PtyProcess {
  write(data: Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Asks the process to stop (SIGHUP, which makes a tmux client detach). Idempotent. */
  kill(): void;
}

export type PtyFactory = (spec: PtySpec, handlers: PtyHandlers) => PtyProcess;

/**
 * Environment of the PTY child: an allowlist, never the daemon's own
 * environment (it holds `DEV_MESH_*` settings and whatever the shell exported).
 * `TMUX_TMPDIR` is forwarded only when set, so a relocated tmux socket is found.
 */
export function ptyEnvironment(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: source.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: source.HOME ?? "/",
    LANG: source.LANG ?? "C.UTF-8",
    TERM: "xterm-256color",
  };
  const tmpdir = source.TMUX_TMPDIR;
  if (tmpdir !== undefined && tmpdir.length > 0) env.TMUX_TMPDIR = tmpdir;
  return env;
}

/** Grace period between SIGHUP and SIGKILL. */
const KILL_GRACE_MS = 2_000;

/** Production factory over Bun's native PTY. Throws when this runtime has none. */
export function createBunPtyFactory(): PtyFactory {
  return (spec, handlers) => {
    const bun = (globalThis as { Bun?: typeof Bun }).Bun;
    if (bun === undefined || typeof bun.spawn !== "function") {
      throw new Error("The PTY bridge needs Bun (>= 1.3.5) for its native PTY.");
    }
    let exited = false;
    const subprocess = bun.spawn([spec.file, ...spec.args], {
      env: { ...spec.env },
      terminal: {
        cols: spec.cols,
        rows: spec.rows,
        data: (_terminal, data) => handlers.onData(data.slice()),
      },
    });
    const terminal = subprocess.terminal;
    if (terminal === undefined) {
      subprocess.kill();
      throw new Error("This Bun has no native PTY support; upgrade to Bun 1.3.5 or newer.");
    }
    void subprocess.exited.then((code) => {
      exited = true;
      try {
        terminal.close();
      } catch {
        // Already closed.
      }
      handlers.onExit(code);
    });
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    return {
      write: (data) => {
        if (!exited) terminal.write(data);
      },
      resize: (cols, rows) => {
        if (!exited) terminal.resize(cols, rows);
      },
      kill: () => {
        if (exited || killTimer !== undefined) return;
        subprocess.kill("SIGHUP");
        killTimer = setTimeout(() => {
          if (!exited) subprocess.kill("SIGKILL");
        }, KILL_GRACE_MS);
        void subprocess.exited.then(() => clearTimeout(killTimer));
      },
    };
  };
}
