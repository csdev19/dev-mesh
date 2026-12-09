import { fstatSync } from "node:fs";
import { createClipboard, type ClipboardService } from "./clipboard";
import { detectGit, type GitContext } from "./git";
import { runCommand, type CommandRunner } from "./process";
import { createTelemetryCollector, type TelemetryCollector } from "./telemetry";

/** Everything commands need from the host OS; tests substitute all of it. */
export interface PlatformServices {
  readonly clipboard: ClipboardService;
  /**
   * Text piped into this process, or `null` when stdin is not a pipe or file
   * (a terminal, or `/dev/null` as a desktop keybinding provides).
   */
  readStdin(): Promise<string | null>;
  cwd(): string;
  /** Repo and branch of a directory; empty outside a git repository. */
  git(cwd: string): Promise<GitContext>;
  /** A fresh CPU/RAM/GPU/Tailscale collector. */
  telemetry(): TelemetryCollector;
}

/** Larger input is cut off here; the inbox limit (90 KB) rejects it long before. */
const MAX_STDIN_BYTES = 1_000_000;

function stdinIsPiped(): boolean {
  try {
    const stat = fstatSync(0);
    return stat.isFIFO() || stat.isFile() || stat.isSocket();
  } catch {
    return false;
  }
}

async function readPipedStdin(): Promise<string | null> {
  if (!stdinIsPiped()) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    chunks.push(buffer);
    size += buffer.length;
    if (size > MAX_STDIN_BYTES) break;
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createPlatformServices(
  env: Readonly<Record<string, string | undefined>>,
  run: CommandRunner = runCommand,
): PlatformServices {
  return {
    clipboard: createClipboard(run, { platform: process.platform, env }),
    readStdin: readPipedStdin,
    cwd: () => process.cwd(),
    git: (cwd) => detectGit(run, cwd),
    telemetry: () => createTelemetryCollector({ run }),
  };
}
