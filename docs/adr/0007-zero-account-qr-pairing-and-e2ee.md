# ADR 0007 — Zero-account cryptographic workspace, 4-lock QR pairing, and E2EE

- **Status:** proposed
- **Date:** 2026-12-07
- **Applies to:** `packages/crypto`, `packages/convex-api`, `apps/cli`, `apps/fullstack-fn-and-convex`
- **Architecture:** [02 — Security & Cryptography Model](../architecture/02-security-and-crypto.md)

## Context

Forcing developers to register an email/password SaaS account or log into a developer Convex account on every machine creates adoption friction and violates zero-trust instincts (especially on shared or work-adjacent devices). At the same time, exposing a Convex HTTPS endpoint without strong authentication invites scraping, pairing brute-force, and cloud-compromise attacks.

Tools like Signal, Syncthing, Threadbear, and Shellular prove that out-of-band QR / short-code pairing with local keypairs gives fast onboarding without sacrificing cryptographic identity.

## Decision

1. **A Workspace is a cryptographic identity, not an email account.** `dev-mesh init` generates a local 256-bit `workspaceKey` (`AES-256-GCM`) and device `Ed25519` signing keypair. Convex stores only an opaque `workspaceHash`, device public keys, and `SHA-256(deviceToken)`.
2. **Pure WebCrypto implementation in `@dev-mesh/crypto`:** Use standard `crypto.subtle` (`Ed25519`, `X25519`, `HKDF-SHA-256`, `AES-256-GCM`, `SHA-256`) with zero native addons so identical code runs in Bun CLI, mobile browser PWA, and Cloudflare Workers.
3. **Four-lock pairing handshake:**
   - Closed pairing door by default (no active session until `dev-mesh pair` is invoked).
   - 8-character Crockford Base32 single-use code (`XXXX-XXXX`), 5-minute TTL, auto-cancelled after 5 failed attempts via `@convex-dev/rate-limiter`.
   - Mandatory human approval on an existing `owner` device verifying a 4-digit visual SAS (`SHA-256(code || pendingPubKey)`), choosing role (`owner` | `runner` | `guest`).
   - Sealed `X25519` box delivers `workspaceKey` to the joining device and is purged 60s after claim.
4. **Revocation and forward secrecy:** `dev-mesh revoke <device>` immediately blocks the device's `tokenHash` in Convex and strips its `Ed25519` public key from runner caches. `dev-mesh rotate-key` bumps `keyVersion` and re-distributes a fresh `workspaceKey` to remaining devices.
5. **Mobile storage persistence:** The PWA requests `navigator.storage.persist()` on link so Android Chrome protects IndexedDB keys against opportunistic eviction; if ever cleared, re-linking takes one 3-second QR scan.

## Alternatives rejected

- **Mandatory Better Auth / OAuth account on every machine:** Slows initial onboarding and requires exposing user session cookies on headless Linux runners and work browsers.
- **Plaintext Convex storage behind bearer tokens only:** Leaves clipboard snippets readable if the cloud backend is ever misconfigured or compromised.
- **Native `libsodium` bindings:** Complicates cross-platform Bun CLI installation and Cloudflare Worker bundling compared to built-in WebCrypto.

## Consequences

- Zero email/password signup wall; linking a laptop or Pixel takes under 15 seconds.
- Losing all linked devices permanently loses E2EE history unless the user saved an optional recovery key (or links an optional backup provider in a future release).
