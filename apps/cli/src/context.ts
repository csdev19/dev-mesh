import { hostname } from "node:os";
import type { DeviceProfile } from "@dev-mesh/application";
import type { Platform } from "@dev-mesh/domain/schemas";
import type { DataPlaneRuntime } from "./dataPlane/runtime";
import type { PlatformServices } from "./platform";
import type { ConvexConnector } from "./transport/convexClient";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  /** Asks one line of input; resolves to `""` when stdin is closed. */
  prompt(question: string): Promise<string>;
}

/** Timings of `dev-mesh up`; tests shorten them. */
export interface DaemonTuning {
  /** Poll period of the run queue on a client without a live subscription. */
  readonly queuePollMs: number;
  /** Revocation listener: how often the device list is re-read. */
  readonly deviceRefreshMs: number;
  /** How often the control plane's copy of this host's actions is examined. */
  readonly actionSyncMs: number;
  /** How often completions the network swallowed are retried. */
  readonly flushMs: number;
  readonly killGraceMs: number;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly telemetryBaseTickMs?: number | undefined;
  readonly firstTelemetryDelayMs?: number | undefined;
}

export const DEFAULT_DAEMON_TUNING: DaemonTuning = {
  queuePollMs: 2_000,
  deviceRefreshMs: 15_000,
  actionSyncMs: 30_000,
  flushMs: 10_000,
  killGraceMs: 5_000,
};

/** Everything a command needs from the outside world; tests substitute all of it. */
export interface CliContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Directory holding `.dev-mesh/`. Taken from `$HOME`. */
  readonly home: string;
  readonly io: CliIo;
  readonly connect: ConvexConnector;
  /** WebSocket client for the daemon; falls back to `connect` (polling) when absent. */
  readonly connectLive?: ConvexConnector | undefined;
  /** Stops `dev-mesh up`. Absent in the real CLI, where SIGINT and SIGTERM do. */
  readonly shutdown?: AbortSignal | undefined;
  readonly daemonTuning?: Partial<DaemonTuning> | undefined;
  readonly sleep: (ms: number) => Promise<void>;
  /** Polling interval of `pair` and `join`. */
  readonly pollIntervalMs: number;
  readonly now: () => number;
  /** Platform facts about this machine; the device name is overridden by `--name`. */
  readonly hostProfile: () => DeviceProfile;
  /** Clipboard, stdin, git and host probes; tests inject fakes (no real clipboard in CI). */
  readonly platform: PlatformServices;
  /** Overrides of tmux, tailscale, PTY and relay access; tests inject fakes. Real ones when absent. */
  readonly dataPlane?: Partial<DataPlaneRuntime> | undefined;
}

const PLATFORMS: Readonly<Record<string, Platform>> = {
  linux: "linux",
  darwin: "macos",
  win32: "windows",
};

export function detectHostProfile(): DeviceProfile {
  return {
    name: hostname().slice(0, 64) || "device",
    platform: PLATFORMS[process.platform] ?? "linux",
    arch: process.arch,
  };
}
