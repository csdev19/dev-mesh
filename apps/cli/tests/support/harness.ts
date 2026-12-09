/// <reference types="vite/client" />
import presenceTest from "@convex-dev/presence/test";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/index";
import type { CliContext, CliIo, DaemonTuning } from "../../src/context";
import type { DataPlaneRuntime } from "../../src/dataPlane/runtime";
import type { ClipboardService } from "../../src/platform/clipboard";
import type { GitContext } from "../../src/platform/git";
import type { ConvexLike } from "../../src/transport/convexClient";
import schema from "../../../../packages/convex-api/convex/schema";

const modules = import.meta.glob("../../../../packages/convex-api/convex/**/*.ts");

/** A fresh in-process Convex backend (the same one `@dev-mesh/convex-api` is tested with). */
export function newBackend() {
  const t = convexTest(schema, modules);
  rateLimiterTest.register(t, "rateLimiter");
  presenceTest.register(t, "presence");
  return t;
}
export type Backend = ReturnType<typeof newBackend>;

/** Lets a test play a hostile control plane: rewrites what a query returns. */
export type ResultTap = (result: unknown) => unknown;

/** Adapts convex-test to the CLI's `ConvexLike`; same shape as `ConvexHttpClient`. */
export function backendClient(t: Backend, tap?: () => ResultTap | undefined): ConvexLike {
  return {
    query: async (ref, args) => {
      const result = await t.query(ref as never, args as never);
      const rewrite = tap?.();
      return (rewrite === undefined ? result : rewrite(result)) as never;
    },
    mutation: (ref, args) => t.mutation(ref as never, args as never),
  };
}

const realSetImmediate = setImmediate;
export const tick = (): Promise<void> => new Promise((resolve) => realSetImmediate(resolve));

export async function waitFor(condition: () => boolean, what: string): Promise<void> {
  // performance.now is not faked; a tick budget would be flaky under load.
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline) {
    if (condition()) return;
    await tick();
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** In-memory clipboard: no real clipboard is needed in CI. */
export class FakeClipboard implements ClipboardService {
  text: string | null = null;
  readError: string | null = null;
  readonly writes: string[] = [];
  async read() {
    return this.readError !== null
      ? ({ data: null, error: this.readError } as const)
      : ({ data: this.text ?? "", error: null } as const);
  }
  async write(text: string) {
    this.writes.push(text);
    this.text = text;
    return { error: null };
  }
}

/** One simulated machine: its own `$HOME`, its own captured terminal. */
export class TestDevice {
  readonly home: string;
  readonly stdout: string[] = [];
  readonly stderr: string[] = [];
  /** Answers `prompt` questions. Replace per scenario. */
  answer: (question: string) => Promise<string> = async () => "";
  /** What `dev-mesh clip` sees on stdin; `null` means "not piped". */
  stdinText: string | null = null;
  readonly clipboard = new FakeClipboard();
  git: GitContext = {};
  /** `dev-mesh up` stops when this aborts (instead of on SIGINT). */
  shutdown: AbortSignal | undefined;
  /** Short intervals for `dev-mesh up`; real timers are used. */
  daemonTuning: Partial<DaemonTuning> | undefined;
  /** When set, every query result is passed through it (a hostile control plane). */
  tap: ResultTap | undefined;
  /** Fakes for tmux, tailscale, PTY and relay; absent means the real ones. */
  dataPlane: Partial<DataPlaneRuntime> | undefined;
  /** What `platform.cwd()` returns. */
  cwd = "/work/project";

  constructor(
    readonly label: string,
    private readonly t: Backend,
  ) {
    this.home = mkdtempSync(join(tmpdir(), `dev-mesh-${label}-`));
  }

  private get io(): CliIo {
    return {
      out: (line) => this.stdout.push(line),
      err: (line) => this.stderr.push(line),
      prompt: async (question) => {
        this.stdout.push(question);
        return this.answer(question);
      },
    };
  }

  private get ctx(): CliContext {
    return {
      env: { HOME: this.home },
      home: this.home,
      io: this.io,
      connect: () => backendClient(this.t, () => this.tap),
      sleep: tick,
      pollIntervalMs: 0,
      ...(this.shutdown !== undefined ? { shutdown: this.shutdown } : {}),
      ...(this.daemonTuning !== undefined ? { daemonTuning: this.daemonTuning } : {}),
      ...(this.dataPlane !== undefined ? { dataPlane: this.dataPlane } : {}),
      now: () => Date.now(),
      hostProfile: () => ({ name: this.label, platform: "linux", arch: "x86_64" }),
      platform: {
        clipboard: this.clipboard,
        readStdin: async () => this.stdinText,
        cwd: () => this.cwd,
        git: async () => this.git,
        telemetry: () => ({
          collect: async (activeRuns = 0) => ({ cpuPct: 10, memPct: 20, activeRuns }),
        }),
      },
    };
  }

  run(...argv: string[]): Promise<number> {
    return runCli(argv, this.ctx);
  }

  dispose(): void {
    rmSync(this.home, { recursive: true, force: true });
  }

  get output(): string {
    return [...this.stdout, ...this.stderr].join("\n");
  }

  get credentialsPath(): string {
    return join(this.home, ".dev-mesh", "credentials.json");
  }

  /** Test-only peek at the stored secrets. */
  credentials(): Record<string, string | number> {
    return JSON.parse(readFileSync(this.credentialsPath, "utf8")) as Record<
      string,
      string | number
    >;
  }

  mode(path: string): number {
    return statSync(path).mode & 0o777;
  }

  /** The most recent `Verification digits: NNNN` line shown on this device. */
  shownDigits(): string | null {
    for (const line of [...this.stdout].reverse()) {
      const match = /Verification digits: (\d{4})/.exec(line);
      if (match) return match[1] as string;
    }
    return null;
  }

  /** The pairing code shown by `dev-mesh pair`. */
  shownCode(): string | null {
    for (const line of this.stdout) {
      const match = /Pairing code: ([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(line);
      if (match) return match[1] as string;
    }
    return null;
  }
}

/** `pair` on `owner` and `join` on `joiner`; the owner confirms the SAS only when both screens agree. */
export async function pairDevices(
  owner: TestDevice,
  joiner: TestDevice,
  convexUrl: string,
  role = "runner",
): Promise<void> {
  owner.answer = async () => {
    await waitFor(() => joiner.shownDigits() !== null, "joiner digits");
    return owner.shownDigits() === joiner.shownDigits() ? "y" : "n";
  };
  const pairing = owner.run("pair", "--role", role);
  await waitFor(() => owner.shownCode() !== null, "pairing code");
  const joining = joiner.run("join", owner.shownCode() as string, "--convex", convexUrl);
  const [ownerCode, joinCode] = await Promise.all([pairing, joining]);
  if (ownerCode !== 0 || joinCode !== 0) {
    throw new Error(`pairing failed: ${owner.output}\n${joiner.output}`);
  }
  owner.answer = async () => "";
}
