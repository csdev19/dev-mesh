import type { CommandRunner } from "./process";

/**
 * On-demand system clipboard access (ADR 0008). Nothing here polls: the
 * clipboard is read once when the user runs `dev-mesh clip` and written once
 * by `dev-mesh inbox copy`.
 */

export interface ClipboardCommand {
  readonly command: string;
  readonly args: readonly string[];
  /** The tool forks into the background and keeps its pipes open. */
  readonly detached?: boolean;
}

export interface ClipboardEnvironment {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const POWERSHELL_UTF8 = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;";

/** `wl-*` talk to Wayland, `xclip`/`xsel` to X11. The session type decides who is tried first. */
function linuxCandidates(op: "read" | "write", env: ClipboardEnvironment["env"]) {
  const wayland: ClipboardCommand =
    op === "read"
      ? { command: "wl-paste", args: ["--no-newline"] }
      : { command: "wl-copy", args: [], detached: true };
  const xclip: ClipboardCommand =
    op === "read"
      ? { command: "xclip", args: ["-o", "-selection", "clipboard"] }
      : { command: "xclip", args: ["-i", "-selection", "clipboard"], detached: true };
  const xsel: ClipboardCommand =
    op === "read"
      ? { command: "xsel", args: ["--clipboard", "--output"] }
      : { command: "xsel", args: ["--clipboard", "--input"], detached: true };
  const onWayland = (env.WAYLAND_DISPLAY ?? "") !== "" || env.XDG_SESSION_TYPE === "wayland";
  return onWayland ? [wayland, xclip, xsel] : [xclip, xsel, wayland];
}

/** The commands to try, in order, for this OS. */
export function clipboardCandidates(
  op: "read" | "write",
  environment: ClipboardEnvironment,
): readonly ClipboardCommand[] {
  switch (environment.platform) {
    case "darwin":
      return [{ command: op === "read" ? "pbpaste" : "pbcopy", args: [] }];
    case "win32": {
      const script =
        op === "read"
          ? `${POWERSHELL_UTF8} Get-Clipboard -Raw`
          : `[Console]::InputEncoding=[Text.Encoding]::UTF8; [Console]::In.ReadToEnd() | Set-Clipboard`;
      return [
        { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", script] },
      ];
    }
    default:
      return linuxCandidates(op, environment.env);
  }
}

export type ClipboardResult =
  | { readonly data: string; readonly error: null }
  | { readonly data: null; readonly error: string };

/** A clipboard the commands can use; tests substitute a fake. */
export interface ClipboardService {
  read(): Promise<ClipboardResult>;
  write(text: string): Promise<{ readonly error: string | null }>;
}

const INSTALL_HINTS: Readonly<Record<string, string>> = {
  darwin: "pbpaste and pbcopy ship with macOS",
  win32: "powershell.exe was not found on PATH",
  linux: "install wl-clipboard (Wayland) or xclip / xsel (X11)",
};

function noToolMessage(op: string, platform: NodeJS.Platform): string {
  const hint = INSTALL_HINTS[platform] ?? INSTALL_HINTS.linux;
  return `No clipboard tool is available to ${op} the clipboard: ${hint}. Pipe the text instead: echo "..." | dev-mesh clip`;
}

export function createClipboard(
  run: CommandRunner,
  environment: ClipboardEnvironment,
): ClipboardService {
  return {
    async read() {
      let lastFailure: string | null = null;
      for (const candidate of clipboardCandidates("read", environment)) {
        const result = await run(candidate.command, candidate.args);
        if (result.ok) return { data: result.stdout, error: null };
        // A missing tool moves on to the next one; a failing tool (empty
        // clipboard, no display) is remembered so the message stays honest.
        if (!result.missing)
          lastFailure = `${candidate.command} failed (exit ${String(result.code)})`;
      }
      return {
        data: null,
        error: lastFailure ?? noToolMessage("read", environment.platform),
      };
    },
    async write(text) {
      let lastFailure: string | null = null;
      for (const candidate of clipboardCandidates("write", environment)) {
        const result = await run(candidate.command, candidate.args, {
          input: text,
          detached: candidate.detached === true,
        });
        if (result.ok) return { error: null };
        if (!result.missing)
          lastFailure = `${candidate.command} failed (exit ${String(result.code)})`;
      }
      return { error: lastFailure ?? noToolMessage("write to", environment.platform) };
    },
  };
}
