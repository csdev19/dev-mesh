import { spawn } from "node:child_process";

export interface RunOptions {
  /** Text written to the command's stdin, then closed. */
  readonly input?: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  /**
   * The command forks a background process that keeps its pipes open
   * (`wl-copy`, `xclip -i`): do not capture output and resolve on exit.
   */
  readonly detached?: boolean;
  /** Keep the tail of stderr in a failed result (never printed raw: it can echo arguments). */
  readonly captureStderr?: boolean;
}

export type RunResult =
  /** Exit code 0. */
  | { readonly ok: true; readonly stdout: string }
  /** `missing`: the executable is not installed. */
  | {
      readonly ok: false;
      readonly missing: boolean;
      readonly stdout: string;
      readonly code: number;
      /** Only with `captureStderr`; at most 2 KB. */
      readonly stderr?: string;
    };

/** Runs one external command. Never throws; a missing executable is a result. */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: RunOptions,
) => Promise<RunResult>;

const DEFAULT_TIMEOUT_MS = 5_000;

/** Real runner over `node:child_process`. No shell: arguments are never interpreted. */
export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve) => {
    let settled = false;
    const settle = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const detached = options.detached === true;
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        stdio: [
          "pipe",
          detached ? "ignore" : "pipe",
          options.captureStderr === true && !detached ? "pipe" : "ignore",
        ],
        windowsHide: true,
      });
    } catch {
      resolve({ ok: false, missing: true, stdout: "", code: -1 });
      return;
    }
    const failure = (missing: boolean, code: number): RunResult =>
      options.captureStderr === true
        ? { ok: false, missing, stdout, code, stderr }
        : { ok: false, missing, stdout, code };
    const timer = setTimeout(() => {
      child.kill();
      settle(failure(false, -1));
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.on("error", (error: NodeJS.ErrnoException) =>
      settle(failure(error.code === "ENOENT", -1)),
    );
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 2048) stderr += chunk.slice(0, 2048 - stderr.length);
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    const finish = (code: number | null) =>
      settle(code === 0 ? { ok: true, stdout } : failure(false, code ?? -1));
    child.on(detached ? "exit" : "close", finish);
    child.stdin?.on("error", () => undefined); // EPIPE when the tool exits early
    child.stdin?.end(options.input ?? "");
  });
