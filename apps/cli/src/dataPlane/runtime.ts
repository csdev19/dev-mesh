import { connect } from "node:net";
import { runCommand, type CommandRunner } from "../platform/process";
import type { AttachHost } from "./attachHost";
import { createBunPtyFactory, type PtyFactory } from "./pty";
import { webSocketConnector, type RelayConnector, type RelayTuning } from "./relayClient";
import type { LocalHost } from "./tailscaleServe";
import { startBridgeServer, type BridgeServer } from "./tmuxBridge";

export interface DataPlaneTuning {
  /** How often the tmux session list is read and compared (default 5 s). */
  readonly pollMs: number;
  /** A snapshot is pushed to Convex at least this often, changed or not (default 45 s). */
  readonly pushMs: number;
  /** `dev-mesh expose` refreshes its preview row this often (default 45 s). */
  readonly exposeRefreshMs: number;
  /** `dev-mesh expose` checks whether `unexpose` removed it this often (default 2 s). */
  readonly exposeWatchMs: number;
  readonly relay?: RelayTuning | undefined;
}

export const DEFAULT_DATA_PLANE_TUNING: DataPlaneTuning = {
  pollMs: 5_000,
  pushMs: 45_000,
  exposeRefreshMs: 45_000,
  exposeWatchMs: 2_000,
};

/** The outside world of the data plane; tests substitute all of it. */
export interface DataPlaneRuntime {
  /** Runs `tmux` and `tailscale`, with an argument array and no shell. */
  readonly run: CommandRunner;
  readonly ptyFactory: PtyFactory;
  readonly connector: RelayConnector;
  readonly startServer: (host: AttachHost, port: number) => BridgeServer;
  /** The loopback address something listens on at `port`, or `null`. */
  readonly probePort: (port: number) => Promise<LocalHost | null>;
  readonly tmuxBinary?: string | undefined;
  readonly tailscaleBinary?: string | undefined;
  readonly tuning: DataPlaneTuning;
}

function canConnect(host: LocalHost, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1_500, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/** Connects to the loopback port: that is the only proof something is really listening. */
export async function probeLocalPort(port: number): Promise<LocalHost | null> {
  if (await canConnect("127.0.0.1", port)) return "127.0.0.1";
  if (await canConnect("::1", port)) return "::1";
  return null;
}

export function defaultDataPlaneRuntime(): DataPlaneRuntime {
  return {
    run: runCommand,
    ptyFactory: createBunPtyFactory(),
    connector: webSocketConnector,
    startServer: (host, port) => startBridgeServer(host, { port }),
    probePort: probeLocalPort,
    tuning: DEFAULT_DATA_PLANE_TUNING,
  };
}
