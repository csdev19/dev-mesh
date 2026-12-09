import { spawn, type ChildProcess } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import { ACTION_OUTPUT_TAIL_MAX_BYTES, normalizeAbsolutePath } from "@dev-mesh/domain/schemas";

/**
 * The only variables a child inherits from the daemon. The daemon's own
 * environment can hold anything (cloud credentials, the user's shell secrets);
 * the workspace key and device token live in `credentials.json`, never in the
 * environment, and are not passed on either way.
 */
export const CHILD_ENV_ALLOWLIST = ["PATH", "HOME", "LANG", "TERM"] as const;
const FALLBACK_PATH = "/usr/local/bin:/usr/bin:/bin";

export function buildChildEnv(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined && value !== "") env[name] = value;
  }
  env.PATH ??= FALLBACK_PATH;
  return env;
}

/**
 * Rolling window over the end of a byte stream. Memory is bounded by `max`
 * plus one chunk, however much the child prints; `total` still counts every
 * byte, so the caller can say the output was truncated.
 */
export class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private seen = 0;

  constructor(readonly max: number = ACTION_OUTPUT_TAIL_MAX_BYTES) {}

  get totalBytes(): number {
    return this.seen;
  }

  push(chunk: Buffer): void {
    this.seen += chunk.length;
    if (chunk.length >= this.max) {
      this.chunks = [chunk.subarray(chunk.length - this.max)];
      this.size = this.max;
      return;
    }
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.chunks.length > 1 && this.size - (this.chunks[0] as Buffer).length >= this.max) {
      this.size -= (this.chunks.shift() as Buffer).length;
    }
  }

  /** The last `max` bytes decoded as UTF-8, cut on a character boundary. */
  text(): string {
    const all = Buffer.concat(this.chunks);
    let start = all.length > this.max ? all.length - this.max : 0;
    // Anything dropped earlier may have split a character at the start.
    if (start > 0 || this.seen > all.length) {
      while (start < all.length && ((all[start] as number) & 0xc0) === 0x80) start += 1;
    }
    return all.subarray(start).toString("utf8");
  }
}

export interface ExecuteInput {
  readonly executable: string;
  /** Already resolved from the LOCAL definition; passed as argv, never to a shell. */
  readonly argv: readonly string[];
  /** Lexically validated cwd; this module resolves symlinks and re-checks it. */
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly allowedCwdPrefixes: readonly string[];
  /** The daemon's environment: only {@link CHILD_ENV_ALLOWLIST} is read from it. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** SIGTERM to SIGKILL grace. Default 5 s. */
  readonly killGraceMs?: number;
  /** How long to wait for pipes to close after the child exits. Default 500 ms. */
  readonly drainMs?: number;
}

export type ExecutionOutcome =
  | {
      readonly kind: "exited";
      /** `succeeded` only for exit code 0. */
      readonly status: "succeeded" | "failed";
      readonly exitCode?: number | undefined;
      /** Set when a signal ended the child that the runner did not send. */
      readonly signal?: string | undefined;
      readonly tail: string;
      readonly totalBytes: number;
    }
  | {
      readonly kind: "timed_out";
      readonly tail: string;
      readonly totalBytes: number;
    }
  | {
      readonly kind: "cancelled";
      readonly reason: string;
      readonly tail: string;
      readonly totalBytes: number;
    }
  | { readonly kind: "cwd_rejected"; readonly message: string }
  | { readonly kind: "spawn_failed"; readonly message: string };

export interface RunningExecution {
  readonly result: Promise<ExecutionOutcome>;
  /** Kills the whole process group (SIGTERM, then SIGKILL after the grace). Idempotent. */
  cancel(reason: string): void;
}

/**
 * Resolves symlinks in `cwd` and in every allowed prefix, and requires the real
 * directory to equal or lie inside a real prefix. The lexical check in
 * `verifyActionRunOnRunner` cannot see a symlink inside an allowed prefix that
 * points elsewhere; this one runs at spawn time, right before the child starts.
 */
export async function resolveAllowedCwd(
  cwd: string,
  allowedPrefixes: readonly string[],
): Promise<
  { readonly ok: true; readonly cwd: string } | { readonly ok: false; readonly message: string }
> {
  if (normalizeAbsolutePath(cwd) === null) {
    return { ok: false, message: "The working directory is not a clean absolute path." };
  }
  let real: string;
  try {
    real = await realpath(cwd);
    if (!(await stat(real)).isDirectory()) {
      return { ok: false, message: "The working directory is not a directory." };
    }
  } catch {
    return { ok: false, message: "The working directory does not exist or is not readable." };
  }
  for (const prefix of allowedPrefixes) {
    if (normalizeAbsolutePath(prefix) === null) continue;
    let realPrefix: string;
    try {
      realPrefix = await realpath(prefix);
    } catch {
      continue;
    }
    if (realPrefix === sep) continue;
    if (
      real === realPrefix ||
      real.startsWith(realPrefix.endsWith(sep) ? realPrefix : realPrefix + sep)
    ) {
      return { ok: true, cwd: real };
    }
  }
  return { ok: false, message: "The real working directory is outside the allowed prefixes." };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Starts one verified command: `spawn(executable, argv, { shell: false })` in
 * its own process group, with a minimal environment, a hard timeout and a
 * rolling tail of the combined stdout/stderr.
 */
export function startExecution(input: ExecuteInput): RunningExecution {
  let cancelReason: string | null = null;
  let killGroup: ((signal: NodeJS.Signals) => void) | null = null;
  let escalate: (() => void) | null = null;

  const cancel = (reason: string): void => {
    if (cancelReason !== null) return;
    cancelReason = reason;
    if (killGroup !== null) {
      killGroup("SIGTERM");
      escalate?.();
    }
  };

  const result = (async (): Promise<ExecutionOutcome> => {
    const resolved = await resolveAllowedCwd(input.cwd, input.allowedCwdPrefixes);
    if (!resolved.ok) return { kind: "cwd_rejected", message: resolved.message };
    if (cancelReason !== null) {
      return { kind: "cancelled", reason: cancelReason, tail: "", totalBytes: 0 };
    }

    const graceMs = input.killGraceMs ?? 5_000;
    const tail = new TailBuffer();
    let child: ChildProcess;
    try {
      child = spawn(input.executable, [...input.argv], {
        cwd: resolved.cwd,
        env: buildChildEnv(input.env),
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        // Own process group, so a timeout can take down the whole tree.
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      return { kind: "spawn_failed", message: spawnMessage(error) };
    }

    return new Promise<ExecutionOutcome>((resolve) => {
      let timedOut = false;
      let settled = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;

      const signalGroup = (signal: NodeJS.Signals): void => {
        try {
          if (process.platform !== "win32" && child.pid !== undefined) {
            process.kill(-child.pid, signal);
          } else {
            child.kill(signal);
          }
        } catch {
          try {
            child.kill(signal);
          } catch {
            // Already gone.
          }
        }
      };
      killGroup = signalGroup;
      escalate = () => {
        killTimer ??= setTimeout(() => signalGroup("SIGKILL"), graceMs);
      };
      if (cancelReason !== null) {
        signalGroup("SIGTERM");
        escalate();
      }

      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        signalGroup("SIGTERM");
        escalate?.();
      }, input.timeoutMs);

      const settle = (outcome: ExecutionOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        resolve(outcome);
      };

      child.stdout?.on("data", (chunk: Buffer) => tail.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => tail.push(chunk));
      child.on("error", (error) => settle({ kind: "spawn_failed", message: spawnMessage(error) }));
      child.on("exit", (code, signal) => {
        clearTimeout(timeoutTimer);
        const killedByUs = timedOut || cancelReason !== null;
        // After a timeout or cancel nothing of this run may linger in the group.
        if (killedByUs) signalGroup("SIGKILL");
        void drain(child, input.drainMs ?? 500).then(() => {
          const totalBytes = tail.totalBytes;
          if (timedOut) return settle({ kind: "timed_out", tail: tail.text(), totalBytes });
          if (cancelReason !== null) {
            return settle({
              kind: "cancelled",
              reason: cancelReason,
              tail: tail.text(),
              totalBytes,
            });
          }
          settle({
            kind: "exited",
            status: code === 0 ? "succeeded" : "failed",
            exitCode: code ?? undefined,
            signal: signal ?? undefined,
            tail: tail.text(),
            totalBytes,
          });
        });
      });
    });
  })();

  return { result, cancel };
}

/** Waits for the pipes to close; a grandchild that keeps them open cannot hold the run hostage. */
async function drain(child: ChildProcess, drainMs: number): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    if (child.stdout === null || child.stderr === null) return resolve();
    let open = 2;
    const done = () => {
      open -= 1;
      if (open === 0) resolve();
    };
    for (const stream of [child.stdout, child.stderr]) {
      if (stream.destroyed || stream.readableEnded) done();
      else stream.once("close", done);
    }
  });
  await Promise.race([closed, delay(drainMs)]);
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function spawnMessage(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT"
    ? "The executable was not found (ENOENT)."
    : code === "EACCES"
      ? "The executable is not permitted to run (EACCES)."
      : "The process could not be started.";
}
