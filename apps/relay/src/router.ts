import { ROOM_ID_PATTERN, parseRole } from "./envelope";
import type { RelayEnv } from "./types";

const ROOMS_PREFIX = "/rooms/";

function text(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * Worker entry logic: `/healthz` and `/rooms/<id>?role=runner|browser`. The relay has no accounts
 * and no tokens: knowing a room id lets a socket occupy a seat, nothing more, because the peers
 * authenticate each other end to end (see the README threat model).
 */
export async function handleRequest(request: Request, env: RelayEnv): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/healthz") {
    if (request.method !== "GET" && request.method !== "HEAD")
      return text("Method not allowed", 405);
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  if (!url.pathname.startsWith(ROOMS_PREFIX)) return text("Not found", 404);

  const roomId = url.pathname.slice(ROOMS_PREFIX.length);
  if (!ROOM_ID_PATTERN.test(roomId)) return text("Invalid room id", 400);
  if (request.method !== "GET") return text("Method not allowed", 405);
  if (parseRole(url.searchParams.get("role")) === null) {
    return text("role must be runner or browser", 400);
  }
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return text("Expected a WebSocket upgrade", 426);
  }
  return env.RELAY_ROOM.get(env.RELAY_ROOM.idFromName(roomId)).fetch(request);
}
