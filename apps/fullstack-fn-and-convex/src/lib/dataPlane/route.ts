import { RELAY_ROLE_BYTE, relayRoomUrl, ROOM_ID_PATTERN } from "@dev-mesh/application";
import type { DirectorySession, DirectoryTransport } from "../control-plane/controlPlane";
import { validateSessionEndpoint } from "../views/endpoints";
import { isDirectoryRowFresh } from "../views/previews";

/**
 * Which way to reach a host's terminal.
 *
 * - Route 1 `tailscale_serve`: a direct `wss://<host>.<tailnet>.ts.net/mesh-pty`
 *   WebSocket, reachable only while this browser is on the tailnet.
 * - Route 2 `e2ee_relay`: the zero-knowledge relay, reachable from anywhere.
 *
 * Both carry the SAME end-to-end handshake, so the route changes who can see
 * ciphertext, never who can read the terminal.
 */
export interface AttachRoute {
  readonly kind: DirectoryTransport;
  /** Validated `wss:` pointer, exactly as the host published it. */
  readonly url: string;
}

export interface ResolveRoutesInput {
  readonly session: DirectorySession;
  /** Every fresh row of the directory: a host's other rows may reveal its relay. */
  readonly sessions: readonly DirectorySession[];
  /** Relay endpoint from workspace or device configuration, the last resort for Route 2. */
  readonly configuredRelayUrl?: string | undefined;
  readonly now: number;
}

/**
 * Candidate routes for one session, in preference order (Route 1 first). The
 * session's own pointer supplies its route; the other route is found from the
 * same host's other rows, then the rest of the workspace, then configuration.
 * Pointers that fail the client-side rules are dropped. May be empty.
 */
export function resolveRoutes(input: ResolveRoutesInput): AttachRoute[] {
  const { session } = input;
  const own = validateSessionEndpoint(session.endpointUrl, session.transport);
  const fresh = input.sessions.filter((row) => isDirectoryRowFresh(row.updatedAt, input.now));

  let direct: AttachRoute | null = null;
  let relay: AttachRoute | null = null;
  if (own !== null) {
    if (session.transport === "tailscale_serve") direct = { kind: "tailscale_serve", url: own };
    else relay = { kind: "e2ee_relay", url: own };
  }
  if (direct === null) {
    const row = fresh.find(
      (candidate) =>
        candidate.deviceId === session.deviceId &&
        candidate.transport === "tailscale_serve" &&
        validateSessionEndpoint(candidate.endpointUrl, "tailscale_serve") !== null,
    );
    if (row !== undefined) direct = { kind: "tailscale_serve", url: row.endpointUrl };
  }
  if (relay === null) {
    const relayRows = fresh.filter(
      (candidate) =>
        candidate.transport === "e2ee_relay" &&
        validateSessionEndpoint(candidate.endpointUrl, "e2ee_relay") !== null,
    );
    const row =
      relayRows.find((candidate) => candidate.deviceId === session.deviceId) ?? relayRows[0];
    if (row !== undefined) relay = { kind: "e2ee_relay", url: row.endpointUrl };
    else if (input.configuredRelayUrl !== undefined) {
      const url = validateSessionEndpoint(input.configuredRelayUrl, "e2ee_relay");
      if (url !== null) relay = { kind: "e2ee_relay", url };
    }
  }
  return [direct, relay].filter((route): route is AttachRoute => route !== null);
}

/** What is known about Route 1 right now. `undefined` means "never tried, assume it works". */
export interface Reachability {
  readonly tailscaleReachable?: boolean | undefined;
}

/**
 * Preference order given what is known: Route 1 first unless it is known to be
 * unreachable from this browser, in which case the relay goes first and Route 1
 * is kept as a last resort. Pure.
 */
export function orderRoutes(
  routes: readonly AttachRoute[],
  reachability: Reachability = {},
): AttachRoute[] {
  const unreachable = (route: AttachRoute) =>
    route.kind === "tailscale_serve" && reachability.tailscaleReachable === false;
  return [...routes.filter((r) => !unreachable(r)), ...routes.filter(unreachable)];
}

/** The route to try first, or `null` when the session cannot be reached at all. */
export function chooseRoute(
  routes: readonly AttachRoute[],
  reachability: Reachability = {},
): AttachRoute | null {
  return orderRoutes(routes, reachability)[0] ?? null;
}

const ROOMS_SUFFIX = /\/rooms\/[A-Za-z0-9_-]+\/?$/;

/**
 * The socket URL for a route. Route 1 is the published address plus `?session=<tmux name>`, which the host's bridge requires. Route 2 is
 * the relay's base (a published `/rooms/<id>` tail is dropped) with THIS
 * browser's own derived room id and `?role=browser`, so a host cannot steer the
 * browser into a room it did not derive.
 */
export function routeSocketUrl(route: AttachRoute, roomId: string, sessionName: string): string {
  if (route.kind === "tailscale_serve") {
    const direct = new URL(route.url);
    direct.search = "";
    direct.searchParams.set("session", sessionName);
    return direct.toString();
  }
  if (!ROOM_ID_PATTERN.test(roomId)) throw new RangeError("Invalid relay room id");
  const base = new URL(route.url);
  base.pathname = base.pathname.replace(ROOMS_SUFFIX, "");
  return relayRoomUrl(base.toString(), roomId, "browser");
}

/** The role byte this browser writes into every relay envelope. */
export const BROWSER_ROLE_BYTE = RELAY_ROLE_BYTE.browser;
