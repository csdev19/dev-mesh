import type { AttachRoute } from "./route";
import { routeSocketUrl } from "./route";
import {
  browserSocketFactory,
  createDirectWsTransport,
  createRelayTransport,
  type SocketFactory,
  type Transport,
} from "./transport";

/**
 * The real transport factory for a terminal connection: Route 1 is a
 * WebSocket to the host's tailnet address, Route 2 goes through the relay.
 * The socket factory is injectable so tests never touch a network.
 */
export function createRouteTransport(
  factory: SocketFactory = browserSocketFactory,
): (route: AttachRoute, roomId: string, sessionName: string) => Transport {
  return (route, roomId, sessionName) => {
    const url = routeSocketUrl(route, roomId, sessionName);
    return route.kind === "tailscale_serve"
      ? createDirectWsTransport(url, factory)
      : createRelayTransport(url, factory);
  };
}
