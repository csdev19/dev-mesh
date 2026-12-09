// Varlock must initialise before anything reads ENV (ADR 0005).
import "@varlock/cloudflare-integration/init";
import { ENV } from "./env.generated";
import { limitsFromEnv } from "./limits";
import { RelayRoom } from "./room";
import { handleRequest } from "./router";
import type { RelayEnv, RoomState } from "./types";

/** The Durable Object bound as `RELAY_ROOM`; one instance per opaque room id. */
export class MeshRelayRoom extends RelayRoom {
  constructor(state: DurableObjectState) {
    super(state as unknown as RoomState, { limits: limitsFromEnv(ENV) });
  }
}

export default {
  fetch(request: Request, env: RelayEnv): Promise<Response> {
    return handleRequest(request, env);
  },
};
