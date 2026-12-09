import type { ActionSignerKey, NonceCache } from "@dev-mesh/application";
import type { DeviceAuth } from "@dev-mesh/domain/repositories";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";
import { sanitizeInline } from "../sanitize";
import type { PolicyStore } from "../storage/policy";
import type { ConvexControlPlane, SessionPointer } from "../transport/convexControlPlane";
import { AttachHost, type DataPlaneLogger } from "./attachHost";
import {
  BRIDGE_SERVE_PATH,
  isSessionAllowed,
  type DataPlanePolicy,
  DEFAULT_DATA_PLANE_POLICY,
} from "./policy";
import { RelayClient } from "./relayClient";
import type { DataPlaneRuntime } from "./runtime";
import { TailscaleServe, mountWssUrl, type ServeMount } from "./tailscaleServe";
import { discoverTmuxSessions, snapshotKey, type TmuxSession } from "./tmuxDiscovery";
import type { BridgeServer } from "./tmuxBridge";

export interface DataPlaneDaemonDeps {
  readonly plane: Pick<ConvexControlPlane, "replaceSessions" | "clearSessions">;
  readonly auth: DeviceAuth;
  readonly credentials: LocalCredentials;
  readonly policy: Pick<PolicyStore, "loadDataPlane">;
  /** The runner's pinned owner keys (same source as the action runner). */
  readonly ownerKeys: () => readonly ActionSignerKey[];
  /** Persisted replay memory for attach tickets. */
  readonly nonces: NonceCache;
  readonly runtime: DataPlaneRuntime;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: DataPlaneLogger;
  readonly now: () => number;
}

export interface DataPlaneHandle {
  readonly transport: "tailscale_serve" | "e2ee_relay";
  /** One discovery + push round; the daemon runs it on a timer, tests call it directly. */
  tick(): Promise<void>;
  stop(): Promise<void>;
}

const BRIDGE_MOUNT: ServeMount = { httpsPort: 443, path: BRIDGE_SERVE_PATH };

/**
 * Starts the data plane of `dev-mesh up` when the host policy asks for it.
 * Returns `null` (after saying why) when it is off or cannot start; the rest of
 * the daemon is unaffected.
 *
 * - Route 1 (`tailscale_serve`): a loopback WebSocket server, mounted by
 *   `tailscale serve` on `/mesh-pty`, only when this node has HTTPS certificates.
 * - Route 2 (`e2ee_relay`): one runner seat per advertised session in the relay
 *   named by `dataPlane.relayUrl`; nothing listens locally.
 *
 * Only tmux sessions that the policy allows are published to Convex. The
 * snapshot is pushed when it changes and at least every `pushMs`, and cleared on stop.
 */
export async function startDataPlane(deps: DataPlaneDaemonDeps): Promise<DataPlaneHandle | null> {
  const { runtime, log } = deps;
  const loaded = await deps.policy.loadDataPlane();
  if (loaded.problem !== undefined) log.warn(`data plane: ${loaded.problem} It stays off.`);
  let policy: DataPlanePolicy = loaded.policy;
  if (!policy.enabled) return null;
  if (!policy.allowPty) {
    log.warn(
      'data plane: enabled, but "allowPty" is false, so no terminal is bridged and no session is advertised.',
    );
    return null;
  }
  if (policy.allowedSessions.length === 0) {
    log.warn(
      'data plane: "allowedSessions" is empty, so no tmux session may be attached (fail closed).',
    );
  }

  const tailscale = new TailscaleServe({
    run: runtime.run,
    ...(runtime.tailscaleBinary !== undefined ? { binary: runtime.tailscaleBinary } : {}),
  });
  const tmuxOptions = {
    run: runtime.run,
    ...(runtime.tmuxBinary !== undefined ? { binary: runtime.tmuxBinary } : {}),
  };
  const host = new AttachHost({
    identity: {
      workspaceId: deps.credentials.workspaceId,
      deviceId: deps.credentials.deviceId,
      signPrivateKey: deps.credentials.signPrivateKey,
      signPublicKey: deps.credentials.signPublicKey,
      workspaceKey: deps.credentials.workspaceKey,
    },
    ownerKeys: deps.ownerKeys,
    nonces: deps.nonces,
    policy: () => policy,
    now: deps.now,
    ptyFactory: runtime.ptyFactory,
    sessionExists: async (name) => {
      const found = await discoverTmuxSessions(tmuxOptions);
      return found.ok && found.sessions.some((s) => s.name === name);
    },
    env: deps.env,
    log,
    ...(runtime.tmuxBinary !== undefined ? { tmuxBinary: runtime.tmuxBinary } : {}),
  });

  // -- pick the route ---------------------------------------------------------
  let transport: "tailscale_serve" | "e2ee_relay";
  let dnsName: string | undefined;
  if (policy.transport !== "e2ee_relay") {
    const probe = await tailscale.probe();
    if (probe.ok) {
      transport = "tailscale_serve";
      dnsName = probe.dnsName;
    } else if (policy.transport === "tailscale_serve" || policy.relayUrl === undefined) {
      log.warn(`data plane: Route 1 unavailable: ${probe.message}`);
      if (policy.transport === "auto" && policy.relayUrl === undefined) {
        log.warn(
          'data plane: no "relayUrl" in the policy either, so there is no route. Staying off.',
        );
      }
      return null;
    } else {
      log.warn(`data plane: Route 1 unavailable (${probe.message}); using the relay.`);
      transport = "e2ee_relay";
    }
  } else {
    transport = "e2ee_relay";
  }
  if (transport === "e2ee_relay" && policy.relayUrl === undefined) {
    log.warn('data plane: transport "e2ee_relay" needs "relayUrl" in the policy. Staying off.');
    return null;
  }

  let server: BridgeServer | null = null;
  let relay: RelayClient | null = null;
  let bridgeEndpoint: string | undefined;
  if (transport === "tailscale_serve" && dnsName !== undefined) {
    try {
      server = runtime.startServer(host, policy.bridgePort);
    } catch (error) {
      log.warn(
        `data plane: cannot listen on 127.0.0.1:${String(policy.bridgePort)} (${error instanceof Error ? sanitizeInline(error.message) : "failed"}).`,
      );
      return null;
    }
    const served = await tailscale.serve(BRIDGE_MOUNT, { host: "127.0.0.1", port: server.port });
    if (!served.ok) {
      server.stop();
      log.warn(`data plane: ${served.message}`);
      return null;
    }
    bridgeEndpoint = mountWssUrl(dnsName, BRIDGE_MOUNT);
    log.info(
      `data plane: Route 1 up. Terminals are reachable by the tailnet at ${bridgeEndpoint} (every attach still needs a signed, single-use ticket).`,
    );
  } else if (policy.relayUrl !== undefined) {
    relay = new RelayClient({
      host,
      relayUrl: policy.relayUrl,
      connector: runtime.connector,
      log,
      ...(runtime.tuning.relay !== undefined ? { tuning: runtime.tuning.relay } : {}),
    });
    log.info(`data plane: Route 2 up. Seats are kept in the relay ${policy.relayUrl}.`);
  }

  // -- the discovery loop -----------------------------------------------------
  let lastKey: string | null = null;
  let lastPushAt = 0;
  let warnedNoTmux = false;
  let lastDropped = 0;
  let lastProblem: string | undefined = loaded.problem;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    const reloaded = await deps.policy.loadDataPlane();
    // Only the allowlist, the client cap and the master switches follow edits live;
    // the route and its ports need a restart.
    policy =
      reloaded.problem === undefined
        ? { ...policy, ...liveFields(reloaded.policy) }
        : closed(policy);
    if (reloaded.problem !== lastProblem) {
      lastProblem = reloaded.problem;
      if (lastProblem !== undefined) {
        log.warn(`data plane: ${lastProblem} Nothing is attachable until it is fixed.`);
      }
    }
    const found = await discoverTmuxSessions(tmuxOptions);
    if (!found.ok) {
      if (!warnedNoTmux) log.warn("data plane: tmux is not installed; no session to advertise.");
      warnedNoTmux = true;
      return;
    }
    if (found.dropped > 0 && found.dropped !== lastDropped) {
      log.warn(
        `data plane: ignored ${String(found.dropped)} tmux session(s) whose name is outside [A-Za-z0-9._:-]{1,64}.`,
      );
    }
    lastDropped = found.dropped;
    const allowed: TmuxSession[] = found.sessions.filter((s) => isSessionAllowed(policy, s.name));
    let endpoints: ReadonlyMap<string, string>;
    if (relay !== null) {
      endpoints = await relay.sync(allowed.map((s) => s.name));
    } else {
      endpoints = new Map(allowed.map((s) => [s.name, bridgeEndpoint ?? ""]));
    }
    const pointers: SessionPointer[] = allowed.flatMap((s) => {
      const endpointUrl = endpoints.get(s.name);
      return endpointUrl === undefined || endpointUrl === ""
        ? []
        : [
            {
              tmuxName: s.name,
              windows: s.windows,
              attachedClients: s.attachedClients,
              transport,
              endpointUrl,
            },
          ];
    });
    const key = `${transport}|${snapshotKey(allowed)}`;
    const now = deps.now();
    if (key === lastKey && now - lastPushAt < runtime.tuning.pushMs) return;
    const pushed = await deps.plane.replaceSessions(deps.auth, pointers);
    if (pushed.error) {
      log.warn(`data plane: could not publish the session list (${pushed.error.code}).`);
      return;
    }
    lastKey = key;
    lastPushAt = now;
  };

  const loop = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      tick()
        .catch((error: unknown) => {
          log.warn(
            `data plane: ${error instanceof Error ? sanitizeInline(error.message) : "failed"}`,
          );
        })
        .finally(loop);
    }, runtime.tuning.pollMs);
  };
  await tick().catch((error: unknown) => {
    log.warn(`data plane: ${error instanceof Error ? sanitizeInline(error.message) : "failed"}`);
  });
  loop();

  return {
    transport,
    tick,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      relay?.stop();
      server?.stop();
      if (server !== null) await tailscale.unserve(BRIDGE_MOUNT).catch(() => undefined);
      // The rows go away with the daemon: nothing is attachable once it is gone.
      await deps.plane.clearSessions(deps.auth).catch(() => undefined);
      log.info("data plane: stopped.");
    },
  };
}

function liveFields(
  next: DataPlanePolicy,
): Pick<DataPlanePolicy, "enabled" | "allowPty" | "allowedSessions" | "maxAttachedClients"> {
  return {
    enabled: next.enabled,
    allowPty: next.allowPty,
    allowedSessions: next.allowedSessions,
    maxAttachedClients: next.maxAttachedClients,
  };
}

/** An unreadable policy file never loosens anything: nothing is allowed until it is fixed. */
function closed(current: DataPlanePolicy): DataPlanePolicy {
  return { ...current, ...liveFields(DEFAULT_DATA_PLANE_POLICY) };
}
