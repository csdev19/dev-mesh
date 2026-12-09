import type { AttachHost, DataSocket, SocketHandler } from "./attachHost";
import { DATA_PLANE_CLOSE } from "./attachHost";
import { BRIDGE_SERVE_PATH } from "./policy";

/**
 * Route 1 server: a WebSocket server on 127.0.0.1 that `tailscale serve` puts
 * behind `https://<host>.<tailnet>.ts.net/mesh-pty`. Browsers connect to
 *
 *   wss://<host>.<tailnet>.ts.net/mesh-pty?session=<tmux name>
 *
 * Everything that matters happens in {@link AttachHost}: the socket carries the
 * same relay envelope, handshake and AES-256-GCM frames as Route 2, so the
 * attach ticket is verified inside an end-to-end encrypted handshake and a
 * client without a valid one is closed with 4401 before anything is spawned.
 * This file only adapts Bun's server to {@link DataSocket}.
 */

export interface BridgeServer {
  readonly port: number;
  stop(): void;
}

interface SocketData {
  readonly session: string | null;
  readonly remote: string;
  handler: SocketHandler | null;
}

const MAX_MESSAGE_BYTES = 64 * 1024;
const FORWARDED_FOR = /^[0-9a-fA-F:.]{2,45}$/;

function isLoopback(address: string): boolean {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

/**
 * The key the per-address limits use for one connection.
 *
 * `tailscale serve` connects from loopback and APPENDS the real peer to
 * `X-Forwarded-For`. A tailnet client can send the header itself, so only the
 * LAST entry (the one the trusted hop added) counts; earlier entries are
 * attacker-controlled and are ignored. A missing or malformed entry falls back
 * to a key unique to this connection (`conn:<n>`), which can neither share a
 * victim's bucket nor escape a limit it never had.
 */
export function remoteKey(
  peer: string | undefined,
  forwarded: string | null,
  connectionId: number,
): string {
  const address = peer ?? "unknown";
  if (!isLoopback(address)) return address;
  const entries = (forwarded ?? "").split(",");
  const last = entries[entries.length - 1]?.trim() ?? "";
  return FORWARDED_FOR.test(last) ? last : `conn:${String(connectionId)}`;
}

let connectionCounter = 0;

export function startBridgeServer(
  host: AttachHost,
  options: { readonly port: number; readonly hostname?: string },
): BridgeServer {
  const bun = (globalThis as { Bun?: typeof Bun }).Bun;
  if (bun === undefined) throw new Error("The PTY bridge server needs Bun.");
  const server = bun.serve<SocketData>({
    // Loopback only: the tailnet reaches it through `tailscale serve`, nothing else does.
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port,
    fetch(request, srv) {
      const url = new URL(request.url);
      // Tailscale may or may not strip the mount path before proxying.
      if (url.pathname !== "/" && url.pathname !== BRIDGE_SERVE_PATH) {
        return new Response("Not found", { status: 404 });
      }
      connectionCounter += 1;
      const remote = remoteKey(
        srv.requestIP(request)?.address,
        request.headers.get("x-forwarded-for"),
        connectionCounter,
      );
      const upgraded = srv.upgrade(request, {
        data: { session: url.searchParams.get("session"), remote, handler: null },
      });
      return upgraded ? undefined : new Response("Expected a WebSocket upgrade", { status: 426 });
    },
    websocket: {
      maxPayloadLength: MAX_MESSAGE_BYTES,
      open(ws) {
        const socket: DataSocket = {
          remoteAddress: ws.data.remote,
          send: (bytes) => {
            ws.sendBinary(bytes);
          },
          close: (code, reason) => ws.close(code, reason),
          bufferedAmount: () => ws.getBufferedAmount(),
        };
        ws.data.handler = host.acceptSocket(socket, ws.data.session);
      },
      message(ws, message) {
        if (typeof message === "string") {
          ws.close(DATA_PLANE_CLOSE.unauthorized, "Unauthorized");
          return;
        }
        ws.data.handler?.message(new Uint8Array(message));
      },
      close(ws) {
        ws.data.handler?.closed();
        ws.data.handler = null;
      },
    },
  });
  return {
    port: server.port ?? options.port,
    stop: () => {
      void server.stop(true);
    },
  };
}
