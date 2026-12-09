import { hostname } from "node:os";
import type { DeviceProfile } from "@dev-mesh/application";
import type { Platform } from "@dev-mesh/domain/schemas";
import type { PlatformServices } from "./platform";
import type { ConvexConnector } from "./transport/convexClient";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  /** Asks one line of input; resolves to `""` when stdin is closed. */
  prompt(question: string): Promise<string>;
}

/** Everything a command needs from the outside world; tests substitute all of it. */
export interface CliContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Directory holding `.dev-mesh/`. Taken from `$HOME`. */
  readonly home: string;
  readonly io: CliIo;
  readonly connect: ConvexConnector;
  readonly sleep: (ms: number) => Promise<void>;
  /** Polling interval of `pair` and `join`. */
  readonly pollIntervalMs: number;
  readonly now: () => number;
  /** Platform facts about this machine; the device name is overridden by `--name`. */
  readonly hostProfile: () => DeviceProfile;
  /** Clipboard, stdin, git and host probes; tests inject fakes (no real clipboard in CI). */
  readonly platform: PlatformServices;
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
