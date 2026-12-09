import type { InboxKind } from "../schemas/inbox";

/**
 * Deterministic, pure artifact classifier for the Mesh Inbox (ADR 0008).
 *
 * Rules run in a fixed order and the first match wins:
 * `localhost_url`, `url`, `diff`, `json`, `error`, `command`, `code`, `note`.
 */

export interface ArtifactClassification {
  readonly kind: InboxKind;
  /** `localhost_url` only: the explicit port, when the URL has one. */
  readonly port?: number;
  /** `localhost_url` only: path + query + hash, `/` when absent. */
  readonly path?: string;
}

const LOCAL_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "0.0.0.0"]);

function parseSingleUrl(text: string): URL | null {
  if (/\s/.test(text) || !/^https?:\/\//i.test(text)) return null;
  try {
    const url = new URL(text);
    return url.hostname.length > 0 ? url : null;
  } catch {
    return null;
  }
}

function isDiff(text: string): boolean {
  if (/^diff --git /m.test(text)) return true;
  if (/^--- (?:a\/|\/dev\/null)/m.test(text) && /^\+\+\+ (?:b\/|\/dev\/null)/m.test(text)) {
    return true;
  }
  return /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(text);
}

function isJson(text: string): boolean {
  const first = text[0];
  if (first !== "{" && first !== "[") return false;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null;
  } catch {
    return false;
  }
}

const ERROR_PATTERNS: readonly RegExp[] = [
  /^Traceback \(most recent call last\)/m,
  /^\s*at\s+(?:[^\s(]+\s+)?\(?[^\s()]+:\d+:\d+\)?\s*$/m,
  /^\s*(?:Uncaught\s+)?(?:[A-Za-z_$][\w$.]*)?(?:Error|Exception):\s/m,
  /^\s*(?:thread '[^']*' panicked at\s|panic:)/m,
  /^\s*error\[E\d{4}\]:/m,
  /^\s*goroutine \d+ \[/m,
];

function isError(text: string): boolean {
  return ERROR_PATTERNS.some((pattern) => pattern.test(text));
}

/** Tools that are almost never the first word of prose. */
const STRONG_COMMANDS = new Set([
  "bun",
  "bunx",
  "npm",
  "npx",
  "pnpm",
  "yarn",
  "deno",
  "git",
  "gh",
  "docker",
  "docker-compose",
  "kubectl",
  "helm",
  "terraform",
  "curl",
  "wget",
  "ssh",
  "scp",
  "rsync",
  "tmux",
  "cargo",
  "rustup",
  "ollama",
  "brew",
  "sudo",
  "systemctl",
  "journalctl",
  "pip",
  "pip3",
  "uv",
  "nix",
  "claude",
  "convex",
  "tailscale",
]);

/** Words that also start English sentences: need shell evidence to count. */
const AMBIGUOUS_COMMANDS = new Set([
  "go",
  "make",
  "cat",
  "cd",
  "ls",
  "node",
  "python",
  "python3",
  "grep",
  "rg",
  "echo",
  "rm",
  "mv",
  "cp",
  "mkdir",
  "chmod",
  "export",
  "source",
  "tail",
  "head",
]);

const SHELL_EVIDENCE =
  /(?:\s-{1,2}[A-Za-z]|\s\||&&|\|\||\s>>?\s|\s\.{0,2}\/|\s~\/|\$\(|\s[\w./-]+\.[A-Za-z]{1,5}(?:\s|$)|\s[A-Z_]+=)/;

function isCommandLine(rawLine: string): boolean {
  let line = rawLine.trim();
  const prompted = /^[$#>]\s+/.test(line);
  if (prompted) line = line.replace(/^[$#>]\s+/, "");
  line = line.replace(/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)+/, "");
  const word = line.match(/^[\w.-]+/)?.[0];
  if (word === undefined) return false;
  const rest = line.slice(word.length);
  if (rest !== "" && !/^\s/.test(rest)) return false;
  if (prompted && /^[\w./-]+$/.test(word)) return true;
  const proseLike =
    /[.?!:]$/.test(line) && !SHELL_EVIDENCE.test(line) && line.split(/\s+/).length > 3;
  if (STRONG_COMMANDS.has(word)) return !proseLike;
  if (AMBIGUOUS_COMMANDS.has(word)) return rest.trim() !== "" && SHELL_EVIDENCE.test(line);
  return false;
}

function isCommand(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#!") && !/^#(?!\s*\$)/.test(line));
  if (lines.length === 0 || lines.length > 40) return false;
  let continued = false;
  let sawCommand = false;
  for (const line of lines) {
    if (continued || /^(?:&&|\|\||\|)/.test(line)) {
      continued = line.endsWith("\\");
      continue;
    }
    if (!isCommandLine(line)) return false;
    sawCommand = true;
    continued = line.endsWith("\\");
  }
  return sawCommand;
}

const CODE_SIGNALS: readonly RegExp[] = [
  /^\s*(?:import\s.+\sfrom\s|import\s+["'{*]|from\s+[\w.]+\s+import\s|#include\s|use\s+[\w:]+;|package\s+\w+)/m,
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|interface|enum)\s+\w+/m,
  /^\s*(?:export\s+)?(?:const|let|var)\s+[\w${[]+.*=/m,
  /^\s*(?:export\s+)?type\s+\w+(?:<.*>)?\s*=/m,
  /^\s*(?:def|fn|func|pub fn|async def|impl|struct|trait)\s+\w+/m,
  /=>\s*[{(]?/,
  /^\s*(?:public|private|protected|static)\s+[\w<>[\]]+\s+\w+/m,
  /[{};]\s*$/m,
  /^\s*(?:if|for|while|switch|try|catch|return)\b.*[({:]\s*$/m,
  /^\s*(?:return|throw)\s+.+;?\s*$/m,
];

function isCode(text: string): boolean {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  const signals = CODE_SIGNALS.filter((pattern) => pattern.test(text)).length;
  if (lines.length >= 2) return signals >= 2;
  return /^(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*(?::[^=]+)?=\s*\S.*;$/.test(lines[0] ?? "");
}

export function classifyArtifact(input: string): ArtifactClassification {
  const text = input.trim();
  if (text === "") return { kind: "note" };

  const url = parseSingleUrl(text);
  if (url) {
    if (LOCAL_HOSTS.has(url.hostname)) {
      const path = `${url.pathname}${url.search}${url.hash}`;
      return url.port === ""
        ? { kind: "localhost_url", path }
        : { kind: "localhost_url", port: Number(url.port), path };
    }
    return { kind: "url" };
  }
  if (isDiff(text)) return { kind: "diff" };
  if (isJson(text)) return { kind: "json" };
  if (isError(text)) return { kind: "error" };
  if (isCommand(text)) return { kind: "command" };
  if (isCode(text)) return { kind: "code" };
  return { kind: "note" };
}
