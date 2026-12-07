# ADR 0008 — Intentional Quick Send Inbox instead of automatic background OS clipboard sync

- **Status:** proposed
- **Date:** 2026-12-07
- **Applies to:** `packages/domain`, `packages/convex-api`, `apps/cli`, `apps/fullstack-fn-and-convex`
- **Architecture:** [01 — System Overview](../architecture/01-system-overview.md)

## Context

The initial Dev Mesh pitch envisioned an automatic "universal developer clipboard" that continuously mirrors the OS clipboard across macOS, Fedora Linux, and Android. Research and real-world OS constraints prove automatic background clipboard sync fails on two of the three target platforms:

1. **Android 10+** blocks background apps from reading the system clipboard (only the focused app or default IME can read it; workarounds like ClipCascade require invasive overlay permissions).
2. **Fedora GNOME / Wayland (Mutter)** lacks reliable global background clipboard capture protocols (as documented in Deskflow's Wayland issues).
3. **Security hazard:** Automatic clipboard sync silently uploads password-manager copies, `.env` secrets, and corporate snippets to every linked device.

## Decision

1. **Replace automatic background polling with an intentional "Quick Send → Mesh Inbox" workflow:**
   - **macOS & Linux:** Global shortcut (`Cmd+Shift+M` / desktop keybinding) or CLI command (`dev-mesh clip`) reads the current system clipboard _on demand_ (`pbpaste` / `wl-paste` / `xclip`) and sends it encrypted to the shared Mesh Inbox.
   - **Android (Pixel):** Installable PWA registers a **`Web Share Target`** (`manifest.webmanifest`) so sharing any URL, text, or snippet from any Android app offers _"Compartir → Dev Mesh"_ natively, alongside a 1-tap _"Paste & Send"_ button when the PWA has focus.
   - **Work laptop (`guest`):** Web-only explicit paste/send — zero daemon, zero automatic background capture.
2. **Developer-aware classification & secret guard run locally before encryption:**
   - Classifies artifacts into `url`, `localhost_url`, `command`, `code`, `json`, `diff`, `error`, or `note`, attaching optional `repo`/`branch` context.
   - Deterministic secret scanner blocks unintentional sends of API keys, `.env` blocks, and private keys, prompting explicit confirmation and defaulting to a **2-minute auto-delete TTL**.

## Alternatives rejected

- **Continuous OS clipboard daemon polling every 500ms:** Broken on Android 10+ and GNOME Wayland, drains battery, and constantly leaks copied passwords/tokens.
- **Native Android Accessibility / Overlay IME hack:** High maintenance burden, Google Play policy friction (as seen with Syncthing-Android's discontinuation), and poor user trust.

## Consequences

- Works reliably across macOS, Fedora Wayland, Android Pixel, and web-only work browsers with zero OS hacks.
- Eliminates accidental secret leakage while preserving the high-frequency "clipboard as connector" daily habit.
