# 03 — Data Model & Realtime Contracts

> **Convex naming invariant (from `CLAUDE.md`):** Every file and directory under `packages/convex-api/convex/` (except `_generated/`) **must be camelCase matching `[A-Za-z0-9_.]`**. Never use hyphens in Convex module filenames.

## Tables (`packages/convex-api/convex/schema.ts`)

v0.1 intentionally uses **six focused tables** plus the `@convex-dev/presence` component. No Postgres/Drizzle tables are required for Dev Mesh runtime state.

### 1. `workspaces`

Opaque cryptographic workspace container (zero PII / no email required).

| Field           | Type         | Notes                                                        |
| --------------- | ------------ | ------------------------------------------------------------ |
| `workspaceHash` | `v.string()` | Unique public identifier derived from initial workspace seed |
| `name`          | `v.string()` | Human-friendly label (e.g., `"Personal Mesh"`)               |
| `keyVersion`    | `v.number()` | Incremented on `workspaceKey` rotation (starts at `1`)       |
| `createdAt`     | `v.number()` | Epoch ms                                                     |

Indexes: `by_workspaceHash(["workspaceHash"])`.

### 2. `devices`

Every linked computer, runner, or mobile browser.

| Field           | Type                                                                                        | Notes                                                             |
| --------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `workspaceId`   | `v.id("workspaces")`                                                                        | Owning workspace                                                  |
| `name`          | `v.string()`                                                                                | Hostname or label (`goodspeed`, `mini`, `pixel-9-pro-xl`)         |
| `role`          | `v.union("owner", "runner", "guest")`                                                       | Authorization tier                                                |
| `platform`      | `v.union("linux", "macos", "windows", "android", "ios", "web")`                             | OS/client type                                                    |
| `arch`          | `v.optional(v.string())`                                                                    | `x86_64`, `arm64`, etc.                                           |
| `capabilities`  | `v.array(v.string())`                                                                       | Declarative tags (`gpu`, `docker`, `ollama`, `tmux`, `tailscale`) |
| `tailscaleHost` | `v.optional(v.string())`                                                                    | MagicDNS hostname when Tailscale is detected (used in v0.2)       |
| `signPublicKey` | `v.string()`                                                                                | Base64url `Ed25519` public key                                    |
| `tokenHash`     | `v.string()`                                                                                | Hex `SHA-256(deviceToken)` — raw token never stored               |
| `keyVersion`    | `v.number()`                                                                                | Latest `workspaceKey` version held by this device                 |
| `telemetry`     | `v.optional(v.object({ cpuPct, memPct, gpuAvailable, gpuUtilPct, activeRuns, updatedAt }))` | Throttled snapshot (updated at most every 20–30s or >5% delta)    |
| `createdAt`     | `v.number()`                                                                                | Epoch ms                                                          |
| `revokedAt`     | `v.optional(v.number())`                                                                    | Non-null immediately blocks all auth                              |

Indexes: `by_workspace(["workspaceId"])`, `by_tokenHash(["tokenHash"])`.

### 3. `pairingSessions`

Short-lived pairing handshake records (auto-purged by scheduled function).

| Field                   | Type                                                                                                      | Notes                                                                |
| ----------------------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `workspaceId`           | `v.id("workspaces")`                                                                                      | Target workspace                                                     |
| `createdByDeviceId`     | `v.id("devices")`                                                                                         | `owner` device that opened the window                                |
| `codeHash`              | `v.string()`                                                                                              | `SHA-256(code)` — raw code never stored                              |
| `status`                | `v.union("open", "pending", "approved", "cancelled", "expired")`                                          | State machine                                                        |
| `failedAttempts`        | `v.number()`                                                                                              | Auto-cancels at `5`                                                  |
| `pendingDevice`         | `v.optional(v.object({ name, platform, arch, capabilities, signPublicKey, exchangePublicKey, sasCode }))` | Populated on `submitRequest`                                         |
| `assignedRole`          | `v.optional(v.union("owner", "runner", "guest"))`                                                         | Chosen by approving owner                                            |
| `encryptedWorkspaceKey` | `v.optional(v.string())`                                                                                  | Sealed box encrypted to `exchangePublicKey` (purged 60s after claim) |
| `issuedTokenHash`       | `v.optional(v.string())`                                                                                  | Used to bind the created device record                               |
| `expiresAt`             | `v.number()`                                                                                              | `createdAt + 5 * 60_000`                                             |
| `createdAt`             | `v.number()`                                                                                              | Epoch ms                                                             |

Indexes: `by_codeHash(["codeHash"])`, `by_workspace_status(["workspaceId", "status"])`.

### 4. `inboxItems` (Mesh Inbox / Clipboard-Connector)

Encrypted cross-device developer artifacts with lightweight cleartext metadata for UI filtering/routing (optional full-metadata E2EE mode configurable later).

| Field              | Type                                                                                  | Notes                                                                          |
| ------------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `workspaceId`      | `v.id("workspaces")`                                                                  | Owning workspace                                                               |
| `sourceDeviceId`   | `v.id("devices")`                                                                     | Originating device                                                             |
| `keyVersion`       | `v.number()`                                                                          | `workspaceKey` version used                                                    |
| `ciphertext`       | `v.string()`                                                                          | Base64url `AES-256-GCM` payload (contains actual text + optional context JSON) |
| `nonce`            | `v.string()`                                                                          | Base64url 96-bit GCM IV                                                        |
| `kind`             | `v.union("url", "localhost_url", "command", "code", "json", "diff", "error", "note")` | Client-classified artifact type                                                |
| `hasSecretWarning` | `v.boolean()`                                                                         | True when client secret-scanner flagged the item                               |
| `projectTag`       | `v.optional(v.string())`                                                              | Optional repo/project label                                                    |
| `pinned`           | `v.boolean()`                                                                         | Prevents automatic cleanup                                                     |
| `expiresAt`        | `v.optional(v.number())`                                                              | Optional TTL (e.g. 2 min for sensitive items, 7d default)                      |
| `createdAt`        | `v.number()`                                                                          | Epoch ms                                                                       |

Indexes: `by_workspace_createdAt(["workspaceId", "createdAt"])`, `by_expiresAt(["expiresAt"])`.

### 5. `actions`

Synchronized action catalog per runner machine.

| Field                | Type                                                           | Notes                                                                               |
| -------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `workspaceId`        | `v.id("workspaces")`                                           | Owning workspace                                                                    |
| `targetDeviceId`     | `v.id("devices")`                                              | Runner machine where this action executes                                           |
| `slug`               | `v.string()`                                                   | Short identifier (`run-tests`, `ollama-qwen`)                                       |
| `label`              | `v.string()`                                                   | UI button title                                                                     |
| `description`        | `v.optional(v.string())`                                       | Human description                                                                   |
| `projectTag`         | `v.optional(v.string())`                                       | Associated project/repo                                                             |
| `executable`         | `v.string()`                                                   | Binary name or absolute path (no `sh -c`)                                           |
| `argsTemplate`       | `v.array(v.string())`                                          | Argv array supporting `{{param}}` placeholders                                      |
| `paramsSchema`       | `v.array(v.object({ name, pattern, defaultValue, required }))` | Regex-validated safe parameters                                                     |
| `cwd`                | `v.string()`                                                   | Working directory on target host                                                    |
| `timeoutMs`          | `v.number()`                                                   | Hard execution cap (default 120_000)                                                |
| `approvalStatus`     | `v.union("approved", "pending_approval", "rejected")`          | Host-controlled approval gate                                                       |
| `versionHash`        | `v.string()`                                                   | `SHA-256` of canonical `{ executable, argsTemplate, paramsSchema, cwd, timeoutMs }` |
| `proposedByDeviceId` | `v.id("devices")`                                              | Who created/edited this revision                                                    |
| `proposerSignature`  | `v.optional(v.string())`                                       | `Ed25519` signature (for opt-in `--trust-owners`)                                   |
| `updatedAt`          | `v.number()`                                                   | Epoch ms                                                                            |

Indexes: `by_workspace_target(["workspaceId", "targetDeviceId"])`, `by_workspace_slug(["workspaceId", "targetDeviceId", "slug"])`.

### 6. `actionRuns`

Signed execution requests and bounded summary output.

| Field                 | Type                                                                           | Notes                                                           |
| --------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `workspaceId`         | `v.id("workspaces")`                                                           | Owning workspace                                                |
| `actionId`            | `v.id("actions")`                                                              | Action being executed                                           |
| `targetDeviceId`      | `v.id("devices")`                                                              | Runner executing the job                                        |
| `requestedByDeviceId` | `v.id("devices")`                                                              | `owner` device that triggered the run                           |
| `actionVersionHash`   | `v.string()`                                                                   | Must match locally approved action hash                         |
| `resolvedParams`      | `v.record(v.string(), v.string())`                                             | Parameter values for this run                                   |
| `nonce`               | `v.string()`                                                                   | Single-use anti-replay nonce                                    |
| `issuedAt`            | `v.number()`                                                                   | Timestamp covered by signature                                  |
| `signature`           | `v.string()`                                                                   | Base64url `Ed25519` signature by `requestedByDeviceId`          |
| `status`              | `v.union("queued", "running", "succeeded", "failed", "rejected", "timed_out")` | Lifecycle state                                                 |
| `exitCode`            | `v.optional(v.number())`                                                       | Process exit code                                               |
| `outputCiphertext`    | `v.optional(v.string())`                                                       | E2EE tail summary (capped at **16 KB** — never full build logs) |
| `outputNonce`         | `v.optional(v.string())`                                                       | GCM IV for `outputCiphertext`                                   |
| `startedAt`           | `v.optional(v.number())`                                                       | Epoch ms                                                        |
| `finishedAt`          | `v.optional(v.number())`                                                       | Epoch ms                                                        |

Indexes: `by_target_status(["targetDeviceId", "status"])`, `by_workspace_issuedAt(["workspaceId", "issuedAt"])`.

## Realtime & Bandwidth Budgets (Convex Best Practices)

1. **Presence via `@convex-dev/presence`:** Devices do **not** run naive 5s `lastSeen` mutations on `devices`. Online/offline state is owned by `@convex-dev/presence` (batched heartbeats + scheduled timeouts), triggering reactive updates only on actual state transitions.
2. **Throttled Telemetry:** `devices.updateTelemetry` runs at most every **25 seconds**, skips writes if `|deltaCpu| < 5%` and `|deltaMem| < 5%` and `activeRuns` is unchanged, and backs off to **120 seconds** when no UI client is present in the workspace room.
3. **Bounded Output:** `actionRuns.outputCiphertext` is strictly truncated to the last **16 KB** of combined stdout/stderr so Convex document size and subscription bandwidth stay tiny and predictable.
4. **Scheduled Sweeps:** Convex scheduled functions expire stale `pairingSessions` (at `expiresAt`) and delete expired `inboxItems` (at `expiresAt`).
