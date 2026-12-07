# Stage 4 Plan (v0.2) — Heavy Data Plane (`tmux` PTY, `localhost` Previews & MCP Bridge)

- **Stack position:** Stage 4 of 4 (builds on `docs/03-plan-stage-3-actions-cli-web`)
- **Target packages:** `packages/convex-api`, `apps/cli`, `apps/fullstack-fn-and-convex`, plus new `apps/relay` (Cloudflare Workers + Durable Objects) and `packages/mcp` (`@dev-mesh/mcp`)
- **Prerequisite:** **v0.1 Graduation Gate** — v0.1 must be in active daily use across real machines for at least 2 weeks before expanding into v0.2 infrastructure.
- **Outcome:** Seamless interactive `tmux` sessions and zero-Mixed-Content `localhost` previews from any browser/mobile device, plus an MCP server so AI coding agents can inspect and invoke your Dev Mesh without vendor lock-in.

## 1. Scope & Explicit Non-Goals

### In Scope

- **Route 1 — Zero-Cost Tailnet Data Plane (`tailscale serve`):**
  - Auto-detect `tailscale` + HTTPS certs (`tailscale status --json`).
  - Publish local web previews (`dev-mesh expose 5173 --label web-dev`) via `tailscale serve` so Convex advertises a real **`https://<host>.<tailnet>.ts.net/...`** URL (zero Mixed Content, works with `127.0.0.1`-bound Vite servers via Tailscale's local reverse proxy).
  - Publish an authenticated local PTY WebSocket bridge (`wss://<host>.<tailnet>.ts.net/mesh-pty`) attached to live `tmux` sessions.
- **Route 2 — Zero-VPN E2EE WebSocket Relay (`apps/relay`):**
  - Minimal Cloudflare Worker + Durable Object acting as a zero-knowledge binary frame forwarder (Shellular model) for users without Tailscale.
  - Multiplexes E2EE `tmux` PTY streams and tunneled `localhost` HTTP previews inside `AES-256-GCM` frames encrypted with ephemeral session keys derived from `workspaceKey` + `Ed25519` handshake.
- **Web/PWA Terminal & Preview UI:**
  - `xterm.js` mobile-ready terminal drawer (Ctrl/Tab/Esc/Arrow accessory key bar for Android Pixel) listing live `tmux` sessions per host.
  - Previews panel with 1-tap open from Inbox `localhost_url` items.
- **MCP Server Bridge (`packages/mcp` — `@dev-mesh/mcp`):**
  - Local stdio MCP server reading `~/.dev-mesh/credentials.json` and exposing 4 read/action tools (`mesh_list_nodes`, `mesh_inbox_send`, `mesh_inbox_list`, `mesh_run_action`) so T3 Code, Claude Code, Codex, and Cursor agents can use Dev Mesh directly.

### Out of Scope (Even in v0.2)

- Generic cross-architecture transparent file-sync/build scheduler (`arm64` ↔ `x86_64`).
- Full RDP/VNC remote desktop streaming (leave to Termix/Guacamole).
- Installing daemons or PTY bridges on corporate `guest` machines (`m5`).

## 2. File-by-File Implementation Plan

### Layer A — Convex Directory Extensions (`packages/convex-api`)

- `convex/schema.ts`: Add lightweight directory tables (metadata pointers only — **zero PTY bytes or HTTP bodies ever enter Convex**):
  - `sessions`: `{ workspaceId, deviceId, tmuxName, windows, attachedClients, transport: "tailscale_serve" | "e2ee_relay", endpointUrl, updatedAt }`.
  - `previews`: `{ workspaceId, deviceId, localPort, label, projectTag, transport, httpsUrl, active, updatedAt }`.
- `convex/sessions.ts` & `convex/previews.ts`: Auth-gated host upsert + workspace list queries.

### Layer B — Route 1: Tailscale Serve & Local PTY Bridge (`apps/cli`)

- `src/dataPlane/tailscaleServe.ts`:
  - Wraps `tailscale serve` CLI to bind a local port (`http://127.0.0.1:<port>`) onto an HTTPS path on the node's MagicDNS hostname, verifying HTTPS cert availability before registering in Convex.
  - Handles clean teardown on `SIGINT`/`SIGTERM` or `dev-mesh unexpose`.
- `src/dataPlane/tmuxBridge.ts`:
  - Discovers live sessions via `tmux list-sessions -F ...`.
  - Spawns a local WebSocket server authenticating connections with a short-lived `Ed25519`-signed attach ticket (prevents unauthorized tailnet peers from attaching even if they reach the port).
  - Bridges `tmux attach-session -t <name>` over a Bun/POSIX PTY (`node-pty` or Bun native PTY when stable; explicit `rebuild:native` script per `CLAUDE.md` — never `postinstall`).
- `src/commands/expose.ts` & `src/commands/sessions.ts`: Manage previews and inspect active `tmux` sessions.

### Layer C — Route 2: E2EE WebSocket Relay (`apps/relay`)

- Cloudflare Worker + Durable Object (`MeshRelayRoom`), configured with Varlock `.env.schema` and `wrangler.jsonc` matching monorepo rules (ADR 0005).
- Protocol:
  1. Both runner and browser connect over `wss://relay.../rooms/<opaqueRoomId>`.
  2. Perform mutual `Ed25519` challenge-response + `X25519` ephemeral session key derivation **end-to-end** (relay never sees plaintext or session keys).
  3. Relay enforces per-room bandwidth quotas and idle timeouts to keep hosting costs predictable; users can self-deploy `apps/relay` to their own free Cloudflare Workers account (`bun run deploy`).

### Layer D — Web/PWA Terminal & Previews (`apps/fullstack-fn-and-convex`)

- `src/routes/sessions.tsx`: Lists `tmux` sessions across online nodes, auto-selects Route 1 (`tailscale_serve`) when reachable or falls back cleanly to Route 2 (`e2ee_relay`), renders `xterm.js` with mobile virtual shortcut keys and auto-reconnect.
- `src/components/PreviewCards.tsx`: Shows live HTTPS preview cards and upgrades `localhost_url` items in the Inbox with a direct _"Open Preview"_ button whenever a matching port is exposed.

### Layer E — MCP Bridge (`packages/mcp`)

- `packages/mcp/src/server.ts`: Standard MCP stdio server using `@modelcontextprotocol/sdk` + `@dev-mesh/application` + `@dev-mesh/crypto`:
  - `mesh_list_nodes`: returns online nodes, capabilities, and latest telemetry.
  - `mesh_inbox_list` / `mesh_inbox_send`: read/send decrypted artifacts (respecting secret scanner).
  - `mesh_run_action`: triggers an already-approved action with Ed25519 signature (never bypasses 3-tier host authorization).

## 3. Verification & Test Matrix

| Test Case                                                                                                   | Expected Behavior                                                                                      |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Expose Vite (`127.0.0.1:5173`) on `goodspeed` via `dev-mesh expose 5173` and open on Pixel over mobile data | Opens over valid HTTPS via `tailscale serve` with zero Mixed Content warnings and working HMR          |
| Attach to `tmux` session on `mini` from Pixel, lock phone, switch Wi-Fi → 5G, unlock                        | `tmux` process stays alive on `mini`; browser cleanly re-attaches without losing terminal state        |
| Inspect frames inside `apps/relay` Durable Object                                                           | Only opaque `AES-256-GCM` ciphertext frames visible; zero plaintext terminal keystrokes or HTTP bodies |
| Connect to local `tmuxBridge` WS without a valid `Ed25519` attach ticket                                    | Immediately closed with `4401 Unauthorized`                                                            |
| Call `mesh_run_action` from an MCP client for an unapproved action                                          | Rejected cleanly with `ACTION_PENDING_APPROVAL`                                                        |

## 4. Definition of Done

- [ ] `bun run verify` passes across all packages including `apps/relay` and `packages/mcp`.
- [ ] Both Route 1 (`tailscale serve`) and Route 2 (`apps/relay` self-hosted on Cloudflare Workers) verified end-to-end on Android Pixel Chrome.
- [ ] MCP server verified from T3 Code / Claude Code to list nodes and run an approved action on `goodspeed`.
