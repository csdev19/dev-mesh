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
    let child;
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        stdio: ["pipe", detached ? "ignore" : "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolve({ ok: false, missing: true, stdout: "", code: -1 });
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      settle({ ok: false, missing: false, stdout, code: -1 });
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.on("error", (error: NodeJS.ErrnoException) =>
      settle({ ok: false, missing: error.code === "ENOENT", stdout, code: -1 }),
    );
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    const finish = (code: number | null) =>
      settle(
        code === 0 ? { ok: true, stdout } : { ok: false, missing: false, stdout, code: code ?? -1 },
      );
    child.on(detached ? "exit" : "close", finish);
    child.stdin?.on("error", () => undefined); // EPIPE when the tool exits early
    child.stdin?.end(options.input ?? "");
  });
