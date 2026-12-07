# Stage 2 Plan — Realtime Presence, Host Telemetry & E2EE Mesh Inbox

- **Stack position:** Stage 2 of 4 (builds on `docs/01-plan-stage-1-crypto-pairing`)
- **Target packages:** `packages/domain`, `packages/application`, `packages/convex-api`, `apps/cli`, `apps/fullstack-fn-and-convex`
- **Prerequisite:** Stage 1 (Crypto + Pairing) merged
- **Outcome:** Machines report live online/offline presence via `@convex-dev/presence`, emit bandwidth-conscious CPU/RAM/GPU telemetry, and exchange encrypted developer artifacts through the **Mesh Inbox** (`dev-mesh clip`, deterministic classifier + secret scanner, TTL expiration, and Android PWA `Web Share Target`).

## 1. Scope & Explicit Non-Goals

### In Scope

- `@convex-dev/presence` integration for low-overhead online/offline tracking per workspace room (zero naive 5-second `lastSeen` DB writes).
- Throttled host telemetry collector in `@dev-mesh/cli` (CPU %, RAM %, GPU availability/utilization, Tailscale MagicDNS detection, active run count) with delta filtering (`>= 5%`) and idle backoff.
- Pure domain artifact classifier + deterministic secret scanner (`@dev-mesh/domain`).
- `inboxItems` Convex table, E2EE push/list/pin/delete mutations, and scheduled TTL expiration cleanup.
- `dev-mesh clip [--tag <project>] [--ttl <duration>] [--force]` (reads current OS clipboard on demand: `pbpaste`, `wl-paste`, `xclip`, or stdin pipe — **no background polling**) + `dev-mesh inbox` CLI reader/copier.
- PWA `manifest.webmanifest` + `/share-target` route handler in `apps/fullstack-fn-and-convex` so Android Pixel exposes _"Compartir → Dev Mesh"_ natively.

### Out of Scope (Deferred)

- Background OS clipboard daemon polling (explicitly rejected by ADR 0008).
- Remote actions catalog & runner daemon execution (Stage 3).
- Full Nodes/Inbox/Actions dashboard UI polish (Stage 3 builds the full v0.1 UI on top of these hooks/routes).

## 2. File-by-File Implementation Plan

### Layer A — `packages/domain` (`@dev-mesh/domain`)

- `src/schemas/inbox.ts`: `InboxKindSchema` (`"url" | "localhost_url" | "command" | "code" | "json" | "diff" | "error" | "note"`), `InboxPayloadSchema` (`{ text, repo?, branch?, cwd?, sourceHost?, title? }`), `InboxItemRecordSchema`, `TelemetrySnapshotSchema`.
- `src/classifiers/classifyArtifact.ts`: Pure deterministic classifier:
  - `localhost_url`: matches `https?://(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?/...` and extracts `{ port, path }`.
  - `url`: valid `https?://` URL.
  - `diff`: starts with `diff --git` or unified hunk headers (`--- a/` / `+++ b/` / `@@ -`).
  - `json`: valid JSON object/array (`JSON.parse` succeeds).
  - `error`: stack-trace patterns (`at ... (file:line:col)`, `Traceback (most recent call last)`, `Error:`, `panic:`).
  - `command`: single/multi-line shell command heuristics (`bun `, `npm `, `git `, `docker `, `curl `, `ssh `, `tmux `, `cargo `, `ollama `, etc.).
  - `code`: multi-line syntax heuristics (imports/braces/keywords) vs fallback `note`.
- `src/classifiers/scanSecrets.ts`: Pure deterministic secret detector (AWS `AKIA...`, GitHub `ghp_`/`github_pat_`, OpenAI/Anthropic `sk-...`, Stripe `sk_live_`, PEM `-----BEGIN ... PRIVATE KEY-----`, JWT 3-segment base64url, `.env` `KEY=VALUE` secret patterns). Returns `{ hasSecret: boolean, matches: SecretKind[] }` (never returns the matched value itself to avoid accidental logging).
- `tests/classifiers.test.ts`: Comprehensive fixture tests for every artifact type and secret pattern (including false-positive guards).

### Layer B — `packages/application` (`@dev-mesh/application`)

- `src/useCases/sendInboxItem.ts`:
  - Runs `classifyArtifact` + `scanSecrets`.
  - If `hasSecret && !input.confirmed`, returns `{ data: null, error: { code: "SECRET_CONFIRMATION_REQUIRED", matches } }`.
  - Defaults TTL to `2 * 60_000` ms when `hasSecret === true` (or `7d` otherwise).
  - Encrypts `InboxPayload` with `workspaceKey` (`AES-256-GCM`, AAD = `workspaceId:inboxItem:keyVersion`) and submits ciphertext + nonce + safe metadata.
- `src/useCases/listInboxItems.ts`: Decrypts items matching current/cached `workspaceKey` version; gracefully flags items encrypted under a rotated/unknown `keyVersion`.
- `src/useCases/telemetryThrottle.ts`: Pure helper deciding whether a new telemetry sample should be sent (`elapsedMs >= 25_000 && (deltaCpu >= 5 || deltaMem >= 5 || activeRunsChanged)` OR `elapsedMs >= 120_000`).
- `tests/inboxUseCases.test.ts`: Secret-block flow, TTL default override, E2EE roundtrip, telemetry throttle math.

### Layer C — `packages/convex-api` (`@dev-mesh/convex-api`)

- `convex/convex.config.ts`: Register `@convex-dev/presence`.
- `convex/schema.ts`: Add `inboxItems` table (`by_workspace_createdAt`, `by_expiresAt`) and optional `telemetry` object on `devices`.
- `convex/presence.ts`: Auth-wrapped presence heartbeat, list, and disconnect mutations delegating to `@convex-dev/presence` (scoped strictly to `workspaceId` after `requireDevice`).
- `convex/devices.ts`: Add `updateTelemetry` (owner/runner only; rejects `guest`, enforces minimum interval guard).
- `convex/inboxItems.ts`:
  - `send` (any non-revoked device, including `guest` web sessions; enforces max ciphertext size `128 KB`; schedules `deleteIfExpired` when `expiresAt` is set).
  - `list` (paginated, newest first, max 50 per page).
  - `togglePin` / `remove` (owner or source device).
  - Internal `deleteIfExpired` (no-op if `pinned === true`).

### Layer D — `apps/cli` (`@dev-mesh/cli`)

- `src/platform/clipboard.ts`: Cross-OS on-demand clipboard reader/writer:
  - macOS: `pbpaste` / `pbcopy`
  - Linux Wayland: `wl-paste --no-newline` / `wl-copy` (fallback to `xclip -o -selection clipboard` on X11)
  - Windows: PowerShell `Get-Clipboard` / `Set-Clipboard`
  - Explicit stdin support (`echo "..." | dev-mesh clip`) so scripts and remote terminals work without a GUI clipboard.
- `src/platform/telemetry.ts`: Reads OS CPU/RAM (`node:os`), optional GPU probe (`nvidia-smi` / `rocm-smi` / Apple Silicon detection), and optional Tailscale MagicDNS detection (`tailscale status --json`, non-fatal if absent).
- `src/commands/clip.ts`: Captures clipboard or stdin, detects git `repo`/`branch` from `cwd`, runs `sendInboxItem` (prompts interactive confirm + 2-min TTL if secret detected unless `--force` is passed).
- `src/commands/inbox.ts`: Lists recent decrypted inbox items and copies any item by index/ID back to the local clipboard (`dev-mesh inbox copy <id>`).

### Layer E — `apps/fullstack-fn-and-convex` (PWA Share Target Foundation)

- `public/manifest.webmanifest`: Installable PWA manifest declaring `share_target` (`action: "/share-target"`, `method: "GET"`, params: `title`, `text`, `url`).
- `src/routes/share-target.tsx`: Receives shared text/URL from Android Pixel, runs client-side classifier + secret guard + E2EE encryption via IndexedDB `workspaceKey`, and posts to `inboxItems.send` in 1 tap.

## 3. Verification & Test Matrix

| Test Case                                                         | Expected Behavior                                                       |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Send an OpenAI key (`sk-...`) or `.env` block via `dev-mesh clip` | Blocked unless explicitly confirmed; defaults TTL to 2 min              |
| Send `http://localhost:5173/checkout` from `goodspeed`            | Classified as `localhost_url` with port `5173` and source host metadata |
| Telemetry sample with `2%` CPU delta after 10 seconds             | Skipped by throttle (0 Convex writes)                                   |
| Device disconnects cleanly or loses network                       | `@convex-dev/presence` marks offline automatically after timeout        |
| Inbox item reaches `expiresAt` (unpinned vs pinned)               | Unpinned deleted by scheduled job; pinned preserved                     |
| `guest` device tries to call `devices.updateTelemetry`            | Rejected with `UNAUTHORIZED`                                            |
| `guest` device calls `inboxItems.send`                            | Succeeds with explicit manual send                                      |

## 4. Definition of Done (Handoff Gate for Claude)

- [ ] `bun run verify` exits `0` across all packages and scripts.
- [ ] `dev-mesh clip` works via stdin pipe and native clipboard (`wl-paste` on Fedora / `pbpaste` on macOS) and immediately appears decrypted in `dev-mesh inbox` on another terminal profile.
- [ ] Android Chrome PWA installability + `manifest.webmanifest` `share_target` schema validates cleanly.
