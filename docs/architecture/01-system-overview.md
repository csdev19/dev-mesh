# 01 — System Overview

## Architectural Pattern: Split-Plane

Dev Mesh separates **lightweight reactive coordination** from **heavy peer-to-peer streaming**:

```text
                 ┌──────────────────────────────────────────────┐
                 │         CONTROL PLANE (Convex — v0.1)        │
                 │  • Zero-account workspaces & device registry │
                 │  • @convex-dev/presence + throttled metrics  │
                 │  • E2EE Mesh Inbox (Clipboard-Connector)     │
                 │  • Synced Actions catalog & short run logs   │
                 └──────────────────────┬───────────────────────┘
                                        │ WebSocket (WSS, small payloads)
         ┌──────────────────────────────┼──────────────────────────────┐
         │                              │                              │
         ▼                              ▼                              ▼
┌─────────────────┐            ┌─────────────────┐            ┌─────────────────┐
│  Linux / GPU    │            │  macOS AlwaysOn │            │  Web / Mobile   │
│  dev-mesh CLI   │            │  dev-mesh CLI   │            │  PWA (Pixel /   │
│  role: owner    │            │  role: runner   │            │  Laptop / Guest)│
└────────┬────────┘            └────────┬────────┘            └────────┬────────┘
         │                              │                              │
         └──────────────┬───────────────┴──────────────┬───────────────┘
                        ▼                              ▼
         ┌─────────────────────────────────────────────────────────────┐
         │              DATA PLANE (v0.2 — Never in Convex)            │
         │  Route 1: tailscale serve (native HTTPS/WSS on tailnet)     │
         │  Route 2: E2EE WebSocket Relay (CF Workers + Durable Obj.)  │
         │  Carries: interactive tmux PTY, localhost HTTP previews     │
         └─────────────────────────────────────────────────────────────┘
```

### Why This Split Matters

1. **Instant shareability in v0.1:** Shipping v0.1 strictly on Convex means any developer can run `npx dev-mesh init`, scan a QR code on their phone, and get a working multi-machine workspace in **30 seconds** — with zero Tailscale, Docker, Nginx, or port-forwarding setup.
2. **Survives sleeping machines:** Like Threadbear, keeping presence history, inbox items, and pending action runs in Convex means your phone can inspect status and queue items even while your laptop lid is closed.
3. **No Convex bandwidth blowup or Mixed Content traps:** Heavy terminal PTYs and `localhost` previews never route through Convex queries/mutations, and in v0.2 they exclusively use HTTPS/WSS (`tailscale serve` or an E2EE WS relay) so mobile browsers never hit Mixed Content or Chrome Local Network Access blocks.

## Device Roles & Trust Boundaries

Every device linked to a workspace holds one explicit role:

| Role         | Typical Machine                                           | Can Approve Pairing? | Can Sign/Trigger Remote Actions?                             | Runs Local Daemon?            | Holds `workspaceKey`?                    |
| ------------ | --------------------------------------------------------- | -------------------- | ------------------------------------------------------------ | ----------------------------- | ---------------------------------------- |
| **`owner`**  | Personal workstation, primary laptop, personal phone PWA  | Yes                  | Yes (with Ed25519 signature)                                 | Optional (PC/Mac yes; PWA no) | Yes                                      |
| **`runner`** | Headless server, always-on Mac mini, GPU box              | No                   | Receives & executes locally approved actions                 | Yes (`dev-mesh up`)           | Yes                                      |
| **`guest`**  | Corporate / work laptop (`m5`), temporary browser session | No                   | No (read-only status + explicit manual inbox send/copy only) | **No daemon installed**       | Scoped / ephemeral (cleared on sign-out) |

> **Corporate laptop rule:** Work machines governed by MDM/DLP (e.g. Microsoft Purview) must **never** run the local daemon, accept remote execution, or rely on Tailscale Taildrop (which can bypass ACLs). When needed, they participate exclusively as a `guest` web browser tab with explicit manual send/copy.

## Deployment Modes (Shareable Day 1 + Self-Hostable)

| Mode                              | Configuration                                                                         | Audience                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| **Hosted Zero-Knowledge Default** | Built-in default Convex URL; CLI generates local E2EE keys                            | Zero-friction 30-second adoption (`npx dev-mesh init`)                  |
| **BYOC (Bring Your Own Convex)**  | `dev-mesh init --convex https://<slug>.convex.cloud` (URL embedded in QR/invite code) | Developers who want 100% ownership of their Convex free-tier deployment |
| **Self-Hosted Convex (Docker)**   | `dev-mesh init --convex https://convex.<tailnet>.ts.net`                              | Maximum air-gap privacy inside a private tailnet                        |

## Positioning vs. Prior Art

| Existing Tool               | Strength We Learn From                                                    | Gap Dev Mesh Solves                                                                               |
| --------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **Termix**                  | Centralized multi-host dashboard, SSH + `tmux` + stats + mobile app       | Sysadmin bastion model; no actionable dev clipboard/inbox or zero-SSH outbound agent              |
| **Shellular**               | Out-of-band QR pairing, `libsodium` E2EE WS relay, tunneled `localhost`   | 1-phone ↔ 1-host focus; no N-to-N multi-machine presence, inbox, or cross-machine actions         |
| **Threadbear**              | Single-use QR pairing + owner's Convex for availability while host sleeps | Bound to chat/agent threads; not a general machine control plane or clipboard connector           |
| **KDE Connect / GSConnect** | Clipboard + file transfer + predefined host command buttons               | LAN-bound; lacks developer context (repo/branch/diff/URL rewriting) and cloud-assisted continuity |
| **Tailscale Serve**         | Effortless valid HTTPS/WSS certificates inside a tailnet                  | Transport primitive only — no unified inbox, action runner, or cross-machine UI                   |
