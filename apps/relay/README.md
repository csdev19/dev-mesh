# @dev-mesh/relay

A small Cloudflare Worker with one Durable Object (`MeshRelayRoom`) that carries Dev Mesh terminal
and preview traffic between a runner (the host that owns the `tmux` session) and a browser when the
two cannot reach each other directly (Route 2). It is zero-knowledge: it forwards opaque bytes
between at most two WebSockets and cannot read, forge or replay them.

## Endpoints

| Path                          | What it does                                                                                    |
| ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `GET /healthz`                | `{"ok":true}`                                                                                   |
| `GET /rooms/<id>?role=<role>` | WebSocket upgrade. `<id>` is 22 to 128 base64url characters; `<role>` is `runner` or `browser`. |

Close codes sent by the relay: `4408` idle timeout, `4409` room full or role already taken, `4429`
bandwidth quota exceeded, `1009` message too large, `1008` wrong role byte, `1002` bad envelope,
`1003` text frame. `4401` is sent by the endpoints when the peer fails the identity or ticket check.

Wire format: every message is `role byte | payload length (u32, big-endian) | payload`. Role byte
`1` is the runner, `2` the browser, `0` a relay notice (`peer joined` / `peer left`). The relay
checks the header and forwards the whole message untouched. The payload is a handshake message or
an AES-256-GCM frame; both are defined and tested in `@dev-mesh/application` (`src/dataPlane`).

## Self-deploy

You need a free Cloudflare account. The Durable Object is SQLite-backed, which the free plan allows.

```sh
bun install
cd apps/relay
bunx wrangler login          # once
bun run deploy               # varlock-wrangler deploy
```

Point the CLI and the web app at the resulting `https://dev-mesh-relay.<you>.workers.dev`. To change
a limit, put it in the git-ignored dotenv file next to `.env.schema` and deploy again. The defaults
live in `.env.schema`:

| Variable                     | Default | Meaning                                                  |
| ---------------------------- | ------- | -------------------------------------------------------- |
| `RELAY_MAX_BYTES_PER_MINUTE` | 6000000 | Room bandwidth, both directions together (token bucket). |
| `RELAY_IDLE_TIMEOUT_MS`      | 300000  | Close the room when no frame crossed it for this long.   |
| `RELAY_MAX_FRAME_BYTES`      | 65536   | Largest forwarded message, header included.              |

Environment rules (ADR 0005): edit `.env.schema` and run `bun run env:generate`; never create a
`.dev.vars` file and never add `vars` to `wrangler.jsonc`.

Local run: `bun run dev` serves the Worker with the real Workers runtime (workerd).

## Threat model

The relay is assumed hostile: whoever runs it, or whoever breaks into it, sees everything it sees
and may change anything it carries.

What it sees: the room id (an HMAC of the workspace key, the target device id and the session name,
so it is unlinkable to a session name or a device), ephemeral X25519 public keys and nonces from the
handshake, message sizes and timing, and the connecting IP addresses. It does not see: device
identities, attach tickets, session names, keystrokes, terminal output or HTTP bodies.

What it cannot do:

- **Read traffic.** Session keys come from an X25519 exchange between the endpoints; the relay holds
  neither half. The Durable Object code imports no cryptography (`zeroKnowledge.test.ts` enforces
  it).
- **Impersonate a peer or run a man in the middle.** The runner signs its ephemeral key with its
  pinned Ed25519 identity, and the browser signs the whole transcript with an owner key the runner
  pins. A swapped key makes a signature or a transcript check fail (tests: "defeats a relay that
  substitutes ...").
- **Replay or reorder.** Frames carry a strict sequence number, bound with the room id and the
  direction into the AEAD data; each direction has its own key; attach tickets are single use and
  expire in at most 60 seconds.

What it can do, and what limits the damage:

- **Deny service.** It can drop, delay or cut any connection. A tmux session survives; the browser
  reconnects. Anyone who knows a room id can occupy a seat (the real peer gets `4409`) until the
  idle timeout, but cannot learn anything or attach: the handshake needs a pinned owner key. Room
  ids are derived from the workspace key on both ends and are never published: the host tells the
  control plane (Convex) only the relay base URL, never a `/rooms/<id>` URL, and Convex refuses a
  relay endpoint with a `/rooms/` path. So the only parties that learn a room id are the workspace
  members who hold the key and the relay itself, which sees every room it serves.
- **Run up your bill.** The per-room bucket, the frame size cap and the idle timeout bound this.
  There is no global rate limit; add a Cloudflare rate-limiting rule on `/rooms/*` if you expose the
  Worker widely.
- **Observe traffic patterns.** Frame sizes and timing leak (for example typing cadence). Frames are
  not padded.

Operational notes: the token bucket and the "last activity" timestamp are partly in memory. A room
evicted from memory (a few seconds of silence) restarts with a full bucket and an idle clock that is
at most a quarter of the timeout stale, so the effective limits are slightly looser across a
hibernation. The relay does not log, and Workers observability is turned off in `wrangler.jsonc`.

## Not verified here

No deploy to a real Cloudflare account was run. The Worker was exercised with `wrangler dev`
(workerd) end to end: a full handshake, an encrypted frame, and a third peer refused with `4409`.
