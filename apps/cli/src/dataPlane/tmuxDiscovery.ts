import type { CommandRunner } from "../platform/process";

/** Same charset and bound as Convex's `requireTmuxName`: a name outside it is never published or attached. */
export const TMUX_NAME_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_SESSIONS = 64;
const MAX_WINDOWS = 1000;
const MAX_ATTACHED = 1000;

export function isValidTmuxName(name: string): boolean {
  return TMUX_NAME_PATTERN.test(name);
}

export interface TmuxSession {
  readonly name: string;
  readonly windows: number;
  readonly attachedClients: number;
}

export interface DiscoveryResult {
  readonly sessions: readonly TmuxSession[];
  /** Sessions skipped because their name is outside the Convex charset (count only; never echoed). */
  readonly dropped: number;
}

/**
 * Parses the output of `tmux list-sessions -F <format>` built by {@link listFormat}.
 *
 * Session names are chosen by whoever can run tmux on this machine and can hold
 * any byte, including newlines, so a name must not be able to forge a record. Every record
 * starts and ends with a random token the name cannot know; a line without both
 * is ignored. A name outside the Convex charset is dropped, not repaired.
 */
export function parseSessionList(stdout: string, token: string): DiscoveryResult {
  const sessions: TmuxSession[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith(`${token} `) || !line.endsWith(` ${token}`)) continue;
    const body = line.slice(token.length + 1, line.length - token.length - 1);
    const match = /^(\d{1,6}) (\d{1,6}) ([\s\S]*)$/.exec(body);
    if (match === null) continue;
    const name = match[3] as string;
    if (!isValidTmuxName(name)) {
      dropped += 1;
      continue;
    }
    if (seen.has(name)) continue;
    seen.add(name);
    sessions.push({
      name,
      windows: Math.min(Math.max(Number(match[1]), 1), MAX_WINDOWS),
      attachedClients: Math.min(Number(match[2]), MAX_ATTACHED),
    });
    if (sessions.length >= MAX_SESSIONS) break;
  }
  return { sessions, dropped };
}

/** The `-F` format: counts first, then the free-form name, wrapped in the unguessable token. */
export function listFormat(token: string): string {
  return `${token} #{session_windows} #{session_attached} #{session_name} ${token}`;
}

export function newToken(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface TmuxDiscoveryOptions {
  readonly run: CommandRunner;
  /** Defaults to `tmux` on PATH. */
  readonly binary?: string;
  /** Test seam: a fixed token. */
  readonly token?: () => string;
}

export type DiscoveryOutcome =
  | ({ readonly ok: true } & DiscoveryResult)
  | { readonly ok: false; readonly reason: "NOT_INSTALLED" };

/**
 * Lists the live tmux sessions. Spawns `tmux` with an argument array, no shell.
 * "No server running" (tmux exits non-zero) is a normal state: an empty list.
 */
export async function discoverTmuxSessions(
  options: TmuxDiscoveryOptions,
): Promise<DiscoveryOutcome> {
  const token = (options.token ?? newToken)();
  const result = await options.run(
    options.binary ?? "tmux",
    ["list-sessions", "-F", listFormat(token)],
    { timeoutMs: 5_000 },
  );
  if (!result.ok) {
    return result.missing ? { ok: false, reason: "NOT_INSTALLED" } : emptyResult();
  }
  return { ok: true, ...parseSessionList(result.stdout, token) };
}

function emptyResult(): DiscoveryOutcome {
  return { ok: true, sessions: [], dropped: 0 };
}

/** Stable comparison key of a snapshot, to push to Convex on change. */
export function snapshotKey(sessions: readonly TmuxSession[]): string {
  return sessions
    .map((s) => `${s.name}\u0000${String(s.windows)}\u0000${String(s.attachedClients)}`)
    .sort()
    .join("\u0001");
}
