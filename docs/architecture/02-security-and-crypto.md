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
3. **Mandatory Human Approval + Visual SAS:** Submitting a valid code puts the joining device in `pending` state and displays a **4-digit Short Authentication String (SAS)** derived from `SHA-256(code || pendingPubKey)` on both devices. The new device receives **nothing** until an `owner` explicitly clicks **Approve** and chooses its role (`owner` | `runner` | `guest`).
4. **Out-of-Band / Sealed Key Delivery:** On approval, the `owner` device encrypts `workspaceKey` to the joining device's ephemeral `X25519` public key and stores the sealed box in `pairingSessions` for 60 seconds, after which the record is purged.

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
