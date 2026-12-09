# 02 — Security & Cryptography Model

## Threat Model

Because the default Convex control plane URL (`https://<slug>.convex.cloud`) is publicly reachable over HTTPS, Dev Mesh is engineered under a **hostile-network, untrusted-cloud** assumption:

1. **Unauthenticated Internet Attacker** discovers your Convex URL and tries to query data, brute-force pairing codes, or spam endpoints.
2. **Compromised Cloud / Database** attacker gains read/write access to Convex tables and attempts to read clipboard payloads or inject malicious shell commands into `actionRuns`.
3. **Lost or Stolen Device** (e.g., stolen Pixel phone or decommissioned laptop) holds a valid `deviceToken` and `workspaceKey`.
4. **Accidental Secret Exfiltration** developer copies an `.env` file or API key and sends it to the shared inbox.
5. **Shell Injection via Action Parameters** malicious or malformed parameter string attempts command injection on a runner host.

## Cryptographic Primitives

All cryptographic operations live in `@dev-mesh/crypto` using **standard WebCrypto** (with zero native C++ addons so the exact same code runs in Bun CLI, browser PWA, and Cloudflare Workers):

- **Symmetric E2EE (`workspaceKey`):** 256-bit random AES-GCM key (`AES-256-GCM`, unique 96-bit random nonce per message, AAD binding `workspaceId + recordType + recordId`).
- **Device Identity & Signing (`deviceSignKeypair`):** `Ed25519` keypair generated locally per device. The private key **never leaves the device**. Convex stores only `publicKey`.
- **Pairing Key Exchange (`deviceExchangeKeypair`):** Ephemeral `X25519` ECDH + `HKDF-SHA-256` + `AES-256-GCM` sealed envelope to deliver `workspaceKey` to a newly approved device without Convex ever seeing plaintext.
- **API Authentication (`deviceToken`):** 256-bit cryptographically random bearer token issued on approval; Convex stores only `SHA-256(deviceToken)` and validates on every query/mutation.

## Defense-in-Depth Layers

### Layer 1 — Zero Public Reads & Strict Auth

Every Convex query and mutation (except the tightly rate-limited `pairing.submitRequest`) requires a valid `deviceToken` whose hash matches an active (`revokedAt === undefined`) row in `devices` belonging to the requested `workspaceId`. Any missing, invalid, or revoked token immediately throws `Unauthorized`.

### Layer 2 — Four-Lock Zero-Account Pairing

Pairing a new device (`dev-mesh join <code>` or scanning the QR from a phone) requires passing **four consecutive gates**:

1. **Closed Door by Default:** No pairing session exists unless an existing `owner` device explicitly ran `dev-mesh pair` (or opened the Pair modal in the Web UI).
2. **Short TTL + High Entropy + Auto-Lockout:** Codes are 8-character Crockford Base32 (`XXXX-XXXX`, ~40 bits), single-use, expire in **5 minutes**, and auto-cancel after **5 failed attempts** globally (enforced with `@convex-dev/rate-limiter`).
3. **Mandatory Human Approval + Visual SAS:** Submitting a valid code puts the joining device in `pending` state and displays a **4-digit Short Authentication String (SAS)** derived on both devices from the pairing code and the canonical JSON of both identities (see "Pairing transcript and sender authentication" below). The new device receives **nothing** until an `owner` explicitly clicks **Approve** and chooses its role (`owner` | `runner` | `guest`).
4. **Out-of-Band / Sealed Key Delivery:** On approval, the `owner` device encrypts `workspaceKey` to the joining device's `X25519` public key, signs the envelope with its `Ed25519` key, and stores it in `pairingSessions` for 60 seconds, after which the record is purged.

#### Pairing transcript and sender authentication

- **SAS input.** `SHA-256("dev-mesh/sas/v1\n" || canonicalJson({v, code, owner: {name, signPublicKey}, joiner: {name, platform, arch, capabilities, tailscaleHost, signPublicKey, exchangePublicKey}}))`, first 32 bits modulo 10000. Undecodable or non-32-byte keys are rejected. Both sides compute it locally; the backend stores no digits.
- **Owner identity.** `submitRequest` returns the owner's `deviceId`, name and `signPublicKey`, read from the owner's device row, so the joiner can compute the same digits. If the backend lies about the owner key, the joiner's digits will not match the owner's screen.
- **Approval re-verification.** The owner passes the digits the human confirmed to `approveJoin`. It re-reads the pending record and refuses when the recomputed digits differ (the record changed after the human looked). After `approve` it also checks that the created device row carries the verified keys, and revokes it otherwise. It refuses to approve while its own `keyVersion` differs from the workspace's: run `dev-mesh sync-key` first.
- **Signed envelope.** The sealed bundle is wrapped in `{v, purpose, context, keyVersion, signerDeviceId, recipientExchangePublicKey, box, signature}`; the `Ed25519` signature covers all of those fields (canonical JSON). The joiner verifies it against the owner key from the SAS, then opens the box, and requires the bundle's `keyVersion` to equal the envelope's. It pins the owner (role `owner`) only after both checks pass.
- **Pinning.** `~/.dev-mesh/trust-cache.json` holds only keys verified through a pairing: the owner pins the joiner at approval, the joiner pins the owner at claim. Keys that merely appear in the control plane's device list are never pinned.
- **Rotation and `sync-key`.** `dev-mesh rotate-key` (and `revoke --rotate`) seals the new key only to the pinned exchange key of each other active device, signs each envelope, and refuses outright if any recipient is unpinned or presents keys different from its pin. A receiving device verifies the envelope against a pinned owner key and rejects any `keyVersion` not greater than its own (replay and downgrade).
- **Transport.** Convex URLs must be `https` (`http` only for `localhost` and `127.0.0.1`), whether they come from `--convex`, the environment, stored credentials or a QR invite.

### Known Limitations

- **Short pairing code (40 bits).** A compromised cloud can crack the code offline from `codeHash` within the 5-minute TTL. With the code it can impersonate the joiner or the owner towards the SAS computation. The SAS protects against a passive or honest-but-curious cloud and against a third-party man in the middle, not against an active backend that cracks the code and races the human. A QR invite carries the code in-band, so it adds no secrecy against the cloud that stores the session. The mitigation path for a later stage is a longer code embedded in the QR, or a PAKE.
- **Owner trust is per machine.** A device pins only the owners it paired with or approved. An owner added later by another owner is "unverified" on a machine that never paired with it, and cannot be used as a signer of a `sync-key` there.
- **Orphaned workspace on a failed first save.** `dev-mesh init` creates the workspace on the control plane before it can save credentials locally, because the ids come from the server. If the local save fails, the workspace is left orphaned and the error says so.

### Layer 3 — Three-Tier Remote Action Authorization (No Arbitrary Cloud RCE)

Convex can store and synchronize action definitions, **but the runner daemon is the final sovereign authority**. A runner host **never** executes an arbitrary shell string from Convex.

1. **No `sh -c` Interpolation:** Actions execute exclusively via `Bun.spawn([executable, ...resolvedArgs])` with argv arrays — shell metacharacters (`;`, `&&`, `|`, `` ` ``, `$()`) are impossible to inject.
2. **Tier 1 — Parameterized Templates (No Re-Approval Needed):** Once a host locally approves an action template (e.g., `["bun", "test", "--filter", "{{suite}}"]` where `suite` matches `^[a-zA-Z0-9._/-]{1,64}$`), any `owner` device can create/edit presets or trigger runs with valid parameters from Convex/mobile immediately.
3. **Tier 2 — Remote Command Edit Requires Local Approval (Default):** Editing the executable, static args, or `cwd` of an action from another machine marks the action `pending_approval` in Convex. The target host displays the exact diff locally (`dev-mesh approve <actionId>`) and refuses execution until approved on-host.
4. **Tier 3 — Opt-In Owner-Signed Remote Edits (`--trust-owners`):** Only if the user explicitly enables `--trust-owners` in the host's local config (`~/.dev-mesh/policy.json`, never editable from Convex), the host accepts remote action changes signed with an `Ed25519` signature from an approved `owner` device's public key.
5. **Signed Run Requests + Anti-Replay:** Every `actionRun` carries an `Ed25519` signature over `{ workspaceId, runId, actionId, actionVersionHash, resolvedParams, issuedAt, nonce }`. The runner verifies: (a) signature matches an active `owner` public key cached locally, (b) `|now - issuedAt| <= 60s`, (c) `nonce` has not been seen, and (d) `actionVersionHash` matches the locally approved definition.

### Layer 4 — Revocation, Key Rotation & Mobile Storage Persistence

- **Immediate Revocation:** Any `owner` can revoke a lost device (`dev-mesh revoke <device>` or UI button). Convex sets `revokedAt`, immediately invalidating its `deviceToken` across all queries/mutations, and broadcasts a revocation event so runner daemons remove its `Ed25519` public key from their local trust cache.
- **Forward Secrecy on Compromise (`workspaceKey` Rotation):** Because revoking a device cannot erase payloads it already decrypted, `dev-mesh rotate-key` generates a new `workspaceKey` (`keyVersion + 1`) and distributes sealed boxes to all remaining non-revoked devices. New inbox items encrypt under the new version.
- **Mobile IndexedDB Durability:** The PWA calls `navigator.storage.persist()` on link so Android Chrome protects IndexedDB keys from opportunistic eviction, and warns clearly if persistence is not granted. Losing browser storage simply requires re-scanning a QR from any `owner` device (3 seconds).

### Layer 5 — Secret Detection & TTL on Mesh Inbox

Before encrypting and sending any item in `dev-mesh clip` or the Web UI, a local deterministic secret scanner inspects the text for high-confidence patterns (AWS keys, GitHub tokens, OpenAI/Anthropic `sk-*` keys, PEM private keys, JWTs, `.env` `KEY=SECRET` blocks). When detected:

- Auto-send is **blocked**; the user must explicitly confirm sending.
- Default TTL drops to **2 minutes** (ephemeral auto-delete via Convex scheduled function) unless overridden.
