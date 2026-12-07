# Dev Mesh — Layered Architecture Blueprint

**Dev Mesh** is an open-source, zero-account developer workspace network that unifies multiple personal machines (Linux GPU workstations, always-on Mac minis, laptops, and mobile phones) into a single real-time control plane — without locking you into a single AI coding tool, VPN, or SaaS login wall.

## Product Thesis

Developers with multi-machine rigs currently glue together 4–5 disconnected tools (`Termix` / SSH for terminals, `Tailscale Serve` for previews, `KDE Connect` / `UniClipboard` for clipboard, `Shellular` / `Threadbear` for mobile access) that share no context. Dev Mesh unifies the **daily high-frequency workflows** into one shareable, 30-second-setup workspace:

1. **Live Machine Presence & Telemetry:** Know which machines are online, their CPU/RAM/GPU availability, and active services in real time.
2. **Mesh Inbox (Actionable Clipboard-Connector):** Intentional _Quick Send_ (`Cmd+Shift+M`, `dev-mesh clip`, or Android PWA `Share → Dev Mesh`) that classifies developer artifacts (URLs, shell commands, code, JSON, diffs, stack traces) and turns them into 1-click cross-machine actions — while blocking accidental secret leaks.
3. **Remote Declared Actions:** Synced action catalog in Convex with a 3-tier authorization model so you can trigger tests, builds, or GPU jobs across machines safely without opening an arbitrary cloud-to-shell RCE hole.
4. **Heavy Data Plane (v0.2):** Interactive `tmux` PTY sessions and `localhost` previews bridged cleanly over `tailscale serve` (HTTPS/WSS) or an optional E2EE WebSocket relay, plus an MCP server for AI agents.

## Scope Boundary: v0.1 vs v0.2

| Release                     | Infrastructure Required                                                          | Capabilities Included                                                                                                                                                                                                                                                        | Explicitly Deferred                                                                            |
| --------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **v0.1 (Shareable Day 1)**  | **Convex only** (default hosted relay or BYOC `--convex <url>`)                  | Zero-account QR/code pairing, E2EE (`workspaceKey`), Ed25519 device signing, `@convex-dev/presence` + throttled telemetry, Mesh Inbox + Android `Web Share Target`, Convex-synced remote actions with 3-tier approval, Web/PWA dashboard + `guest` web mode for work laptops | Live PTY/`tmux` streaming, `localhost` HTTP tunneling, file/`rsync` workspace sync, MCP server |
| **v0.2 (Heavy Data Plane)** | v0.1 + **`tailscale serve`** (zero-cost) or **Cloudflare Workers E2EE WS Relay** | Interactive `tmux` web/mobile terminal (`xterm.js`), zero-Mixed-Content `localhost` previews, optional `@dev-mesh/mcp` agent bridge                                                                                                                                          | Generic cross-arch transparent distributed build scheduler                                     |

## Reading Order

1. [01 — System Overview](./01-system-overview.md) — Topology, device roles, onboarding flow, and prior-art positioning.
2. [02 — Security & Cryptography](./02-security-and-crypto.md) — Threat model, Zero-Account E2EE, Ed25519 signed actions, 4-lock pairing, revocation, and work-machine isolation.
3. [03 — Data Model & Realtime Contracts](./03-data-model.md) — Convex tables, indexes, presence/throttling budgets, and TTL rules.
4. [04 — Monorepo Layers & Boundaries](./04-layers-and-boundaries.md) — DDD + Hexagonal package rules, repo gotchas, and template cleanup strategy.

## Architecture Decision Records (ADRs)

- [ADR 0006 — Split-Plane: Convex Control Plane + Deferred Heavy Data Plane](../adr/0006-split-plane-convex-and-data-plane.md)
- [ADR 0007 — Zero-Account Cryptographic Workspace, QR Pairing & BYOC](../adr/0007-zero-account-qr-pairing-and-e2ee.md)
- [ADR 0008 — Intentional Quick Send Inbox over Background OS Clipboard](../adr/0008-quick-send-inbox-over-background-clipboard.md)
- [ADR 0009 — Three-Tier Authorization for Remote-Editable Actions](../adr/0009-three-tier-remote-action-authorization.md)

## Layered Implementation Plans (Stacked PRs)

Each implementation stage has its own stacked plan PR under `docs/plans/` designed for deterministic execution once implementation begins:

- **Stage 1 (`docs/01-plan-stage-1-crypto-pairing`):** Domain schemas, `@dev-mesh/crypto` (WebCrypto Ed25519/X25519/AES-256-GCM), Convex core schema, and zero-account QR/code pairing.
- **Stage 2 (`docs/02-plan-stage-2-presence-inbox`):** `@convex-dev/presence`, throttled host telemetry, E2EE Mesh Inbox, content classifier + secret guard, `dev-mesh clip`, and PWA `Web Share Target`.
- **Stage 3 (`docs/03-plan-stage-3-actions-cli-web`):** Convex-synced actions catalog, 3-tier host authorization, CLI daemon (`dev-mesh up/run`), and Web/PWA v0.1 dashboard + guest mode.
- **Stage 4 (`docs/04-plan-stage-4-v02-data-plane`):** v0.2 Heavy Data Plane (`tailscale serve` HTTPS/WSS previews & `tmux` PTY, Cloudflare Workers E2EE WS Relay, and `@dev-mesh/mcp`).
