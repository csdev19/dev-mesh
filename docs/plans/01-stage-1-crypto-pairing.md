# Stage 1 Plan — Domain Schemas, Crypto Primitives & Zero-Account Pairing

- **Stack position:** Stage 1 of 4 (builds on `docs/00-architecture`)
- **Target packages:** `packages/domain`, `packages/crypto`, `packages/application`, `packages/convex-api`, `apps/cli`
- **Prerequisite:** Architecture blueprint (`docs/architecture/`) approved
- **Outcome:** Any two machines can run `dev-mesh init` / `dev-mesh pair` / `dev-mesh join <code>` over a default or BYOC Convex backend, complete the 4-lock E2EE handshake, verify a 4-digit SAS, assign a role (`owner` | `runner` | `guest`), and revoke or rotate keys — with 100% unit + security-attack test coverage.

## 1. Scope & Explicit Non-Goals

### In Scope

- Core Zod schemas and domain types for workspaces, devices, roles, pairing sessions, and error codes (`@dev-mesh/domain`).
- Complete pure-WebCrypto implementation (`@dev-mesh/crypto`): `Ed25519` signing/verification, `X25519` sealed box key delivery, `AES-256-GCM` E2EE encryption with AAD, canonical JSON serialization, 8-char Crockford Base32 pairing codes, 4-digit visual SAS, and `SHA-256` token hashing.
- Pure application use cases (`@dev-mesh/application`): `initWorkspace`, `openPairingSession`, `submitPairingJoin`, `approvePairing`, `claimSealedWorkspaceKey`, `revokeDevice`, `rotateWorkspaceKey`.
- Convex schema (`workspaces`, `devices`, `pairingSessions`), auth helper (`requireAuthenticatedDevice`), `@convex-dev/rate-limiter` guard on `pairingSessions.submitRequest`, and scheduled 5-min expiration + 60s post-claim purge (`@dev-mesh/convex-api`, camelCase module names only).
- CLI commands in `@dev-mesh/cli`: `dev-mesh init [--convex <url>] [--name <label>]`, `dev-mesh pair [--qr]`, `dev-mesh join <code> [--convex <url>]`, `dev-mesh devices`, `dev-mesh revoke <deviceId>`, `dev-mesh rotate-key`, with local `~/.dev-mesh/credentials.json` (mode `0600`) and `~/.dev-mesh/trust-cache.json`.

### Out of Scope (Deferred to Later Stages)

- `@convex-dev/presence` and host telemetry (Stage 2).
- `inboxItems`, clipboard capture, secret scanner, PWA UI (Stage 2 & Stage 3).
- `actions`, `actionRuns`, and runner daemon loop (Stage 3).
- `tailscale serve` / WebSocket Relay / `tmux` PTY (Stage 4 / v0.2).

## 2. File-by-File Implementation Plan

### Layer A — `packages/domain` (`@dev-mesh/domain`)

- `src/schemas/device.ts`: `DeviceRoleSchema` (`"owner" | "runner" | "guest"`), `PlatformSchema`, `DeviceCapabilitySchema`, `DeviceSchema`, `CreateDeviceInputSchema`.
- `src/schemas/pairing.ts`: `PairingStatusSchema`, `PairingCodeSchema` (normalized `XXXX-XXXX` Crockford Base32), `PendingDeviceSchema`, `PairingInvitePayloadSchema` (`{ convexUrl, code, version }`).
- `src/repositories/meshControlPort.ts`: Pure port interfaces (`IWorkspaceStore`, `IPairingPort`, `ICredentialStore`) using `@dev-mesh/domain/types` `Result<T, E>` (`{ data, error }`).
- `src/errors/meshErrors.ts`: Typed domain error union (`UNAUTHORIZED`, `PAIRING_CLOSED`, `PAIRING_EXPIRED`, `PAIRING_LOCKED`, `INVALID_SIGNATURE`, `DECRYPT_FAILED`, `DEVICE_REVOKED`).
- `tests/schemas.test.ts`: Validation & edge-case tests for all new schemas.

### Layer B — `packages/crypto` (`@dev-mesh/crypto`)

Use **pure WebCrypto (`globalThis.crypto.subtle`)** — verified compatible across Bun, Chrome/Android PWA, and Cloudflare Workers with zero native addons.

- `src/encoding.ts`: Base64url encode/decode, Crockford Base32 generator (`generatePairingCode()`), canonical deterministic JSON serializer (`canonicalJson(obj)` — sorted keys, no whitespace).
- `src/hash.ts`: `sha256Hex`, `deriveWorkspaceHash(workspaceKey)`, `deriveSasCode(code, exchangePublicKey)` (4-digit human verification string).
- `src/symmetric.ts`: `generateWorkspaceKey()`, `encryptPayload(key, plaintext, aad)`, `decryptPayload(key, ciphertext, nonce, aad)` (`AES-256-GCM`, 96-bit random IV).
- `src/signing.ts`: `generateSigningKeypair()` (`Ed25519`), `signCanonical(privateKey, payload)`, `verifyCanonical(publicKey, payload, signature)`.
- `src/sealedBox.ts`: `generateExchangeKeypair()` (`X25519`), `sealWorkspaceKey(recipientPubKey, workspaceKey, context)`, `openWorkspaceKey(recipientPrivKey, sealedBox, context)` (`X25519` ECDH + `HKDF-SHA-256` + `AES-256-GCM`).
- `src/index.ts`: Barrel export + `CRYPTO_PROTOCOL_VERSION = 1`.
- `tests/crypto.test.ts`: Roundtrip tests, tamper detection (modified ciphertext, wrong AAD, wrong public key), deterministic canonical JSON, SAS collision sanity checks.

### Layer C — `packages/application` (`@dev-mesh/application`)

- `src/useCases/initWorkspace.ts`: Orchestrates local keygen + `workspaces.create` + writing credentials (`mode 0600`).
- `src/useCases/pairingFlow.ts`:
  - `openPairing`: generates code + hashes it + calls `pairingSessions.open` + builds QR URI (`devmesh://join?c=...&u=...`).
  - `submitJoin`: parses code or QR URI, generates device signing & ephemeral exchange keypairs, calls `pairingSessions.submitRequest`, returns 4-digit SAS to display.
  - `approveJoin`: verifies `owner` role, seals `workspaceKey` to `pendingDevice.exchangePublicKey`, issues new `deviceToken` (sending only `tokenHash` + sealed token/key bundle), calls `pairingSessions.approve`.
  - `claimApproval`: polls/subscribes until `approved`, unseals `workspaceKey` + `deviceToken`, persists local credentials, triggers `pairingSessions.ackClaim`.
- `src/useCases/revokeAndRotate.ts`: `revokeDevice` + `rotateWorkspaceKey` (distributes new sealed `workspaceKey` to all non-revoked devices).
- `tests/pairingFlow.test.ts`: End-to-end mocked-port handshake test including happy path, rejection, expiration, and revocation.

### Layer D — `packages/convex-api` (`@dev-mesh/convex-api`)

> **Reminder:** Strictly camelCase filenames under `convex/` (`pairingSessions.ts`, `workspaces.ts`, `devices.ts`, `lib/auth.ts`). `tests/modulePaths.test.ts` enforces this in `bun run verify`.

- `convex/schema.ts`: Add `workspaces`, `devices`, `pairingSessions` tables with indexes from `docs/architecture/03-data-model.md`.
- `convex/lib/auth.ts`: `requireDevice(ctx, workspaceId, tokenHash)` — checks active non-revoked device; `requireOwner(ctx, workspaceId, tokenHash)`.
- `convex/workspaces.ts`: `create` (bootstrap first owner device), `get` (auth-gated).
- `convex/devices.ts`: `list`, `revoke` (owner-only, sets `revokedAt`), `updateKeyVersion`.
- `convex/pairingSessions.ts`:
  - `open` (owner-only, creates 5-min session, schedules `expireSession`).
  - `submitRequest` (unauthenticated, protected by `@convex-dev/rate-limiter` + `failedAttempts >= 5` hard cancel, rejects if no open session matches `codeHash`).
  - `approve` (owner-only, writes `encryptedWorkspaceKey`, creates target `devices` row with `assignedRole`, schedules 60s `purgeSecrets`).
  - `cancel` / `ackClaim` / internal `expireSession` & `purgeSecrets`.
- `convex/convex.config.ts`: Register `@convex-dev/rate-limiter`.

### Layer E — `apps/cli` (`@dev-mesh/cli`)

- `src/storage/credentials.ts`: Read/write `~/.dev-mesh/credentials.json` with `0o600` permissions (refuse world-readable files on Unix).
- `src/transport/convexClient.ts`: Thin wrapper over `convex/browser` (`ConvexClient` / `ConvexHttpClient`) supporting default URL or `--convex <url>` BYOC override.
- `src/commands/init.ts`, `pair.ts`, `join.ts`, `devices.ts`, `revoke.ts`, `rotateKey.ts`: Clean terminal UX with ASCII QR rendering in `pair` and visual 4-digit SAS confirmation prompt before approving.
- `tests/credentials.test.ts` & `tests/cliPairing.test.ts`: File permissions (`0600`), BYOC URL parsing, QR URI roundtrip.

## 3. Security & Verification Test Matrix

| Test Case                                                              | Expected Behavior                                                              |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Call `devices.list` with missing or invalid `deviceToken`              | Throws `UNAUTHORIZED`, returns zero data                                       |
| Call `pairingSessions.submitRequest` when no pairing session is open   | Throws `PAIRING_CLOSED`, rate-limited                                          |
| Submit 5 wrong pairing codes against an open session                   | 5th failure sets status `cancelled`; 6th attempt fails even with the real code |
| Submit valid code after 5-minute TTL                                   | Rejected as `PAIRING_EXPIRED`                                                  |
| Modify 1 byte of `ciphertext` or `aad` in E2EE envelope                | `decryptPayload` returns `DECRYPT_FAILED`                                      |
| Approve pairing as a `runner` or `guest` device                        | Rejected with `UNAUTHORIZED` (owner-only)                                      |
| Revoke a device and immediately call `devices.list` with its old token | Immediately rejected with `DEVICE_REVOKED`                                     |
| Verify `packages/convex-api/tests/modulePaths.test.ts`                 | Passes (no hyphenated filenames in `convex/`)                                  |

## 4. Definition of Done (Handoff Gate for Claude)

- [ ] `bun run verify` passes (`oxlint`, `oxfmt --check`, `env:check`, `build`, `check-types`, all workspace + script tests).
- [ ] Manual smoke test between 2 local terminal profiles (`HOME=/tmp/mesh-a` and `HOME=/tmp/mesh-b`) against `convex dev` completes `init -> pair -> join -> SAS verify -> approve -> devices -> revoke`.
- [ ] Zero plaintext `workspaceKey` or raw `deviceToken` stored in Convex tables or logged to stdout.
