# ADR 0006 — Split-Plane architecture: Convex control plane in v0.1, deferred heavy data plane in v0.2

- **Status:** proposed
- **Date:** 2026-12-07
- **Applies to:** `packages/convex-api`, `apps/cli`, `apps/fullstack-fn-and-convex`
- **Architecture:** [01 — System Overview](../architecture/01-system-overview.md)

## Context

Developers running multiple machines (Linux GPU box, always-on Mac mini, personal laptop, Android phone) want a single unified workspace app rather than stitching together Termix, Shellular, KDE Connect, and Tailscale Serve. However, an adversarial prior-art and technical audit identified two fatal traps in building a monolithic mesh on day one:

1. **Routing PTY streams and `localhost` HTTP traffic through Convex** explodes bandwidth, latency, and database write limits.
2. **Connecting an HTTPS PWA directly to `http://host:port` over Tailscale MagicDNS** fails in modern mobile browsers due to Mixed Content (`ws://` blocked on HTTPS origins), `127.0.0.1` loopback binding, and Chrome's Local Network Access restrictions.
3. **Requiring Tailscale or a self-hosted hub from minute zero** prevents sharing the tool with other developers for instant 30-second adoption.

## Decision

1. **v0.1 runs 100% on Convex (Control Plane only):** Machine presence (`@convex-dev/presence`), throttled telemetry, E2EE Mesh Inbox (Clipboard-Connector), and synced remote actions with bounded summary output (`<= 16 KB`). Any developer can install and share it immediately with zero VPN, Docker, or relay server setup.
2. **v0.2 plugs in the Heavy Data Plane without rewriting v0.1:** Interactive `tmux` PTY sessions and `localhost` previews travel exclusively outside Convex through either:
   - **Route 1 (Zero-cost Tailnet):** `tailscale serve` providing real HTTPS/WSS certificates inside the user's tailnet.
   - **Route 2 (Zero-VPN):** An optional E2EE WebSocket relay (Cloudflare Workers + Durable Objects, inspired by Shellular) for users without Tailscale.
3. **BYOC (Bring Your Own Convex) is first-class:** Users can run against the default zero-knowledge Convex deployment or pass `--convex <url>` to use their own Convex Cloud or self-hosted Docker Convex instance.

## Alternatives rejected

- **Self-hosted hub on Mac mini + Tailscale only (Termix model):** Simpler for a single personal setup, but breaks the requirement that Dev Mesh be shareable and usable in 30 seconds by developers without Tailscale or an always-on host.
- **Full WebSocket relay + Convex on Day 1:** Doubles infrastructure maintenance and bandwidth cost before validating the daily core habit (Inbox + Presence + Remote Actions).
- **Direct `http://magicdns:port` rewriting from an HTTPS PWA:** Fails due to Mixed Content, loopback binding (`127.0.0.1`), and browser Local Network Access prompts.

## Consequences

- v0.1 stays fast to build, cheap to run, and immediately shareable with one command (`npx dev-mesh`).
- Live `tmux` terminals and `localhost` previews wait until v0.2 (explicitly guarded behind v0.1 daily usage validation).
