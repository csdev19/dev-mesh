# Stage 3 Plan — Remote Declared Actions, CLI Daemon & Web/PWA v0.1 Release

- **Stack position:** Stage 3 of 4 (builds on `docs/02-plan-stage-2-presence-inbox`)
- **Target packages:** `packages/domain`, `packages/application`, `packages/convex-api`, `apps/cli`, `apps/fullstack-fn-and-convex`
- **Prerequisite:** Stage 2 (Presence + Mesh Inbox) merged
- **Outcome:** Complete, **shareable v0.1 release** of Dev Mesh. Users can run `dev-mesh up` on Linux/macOS runners, manage and trigger signed remote actions across machines with 3-tier authorization, and operate the entire workspace from a clean Web/PWA dashboard (including Android Pixel PWA and `guest` web-only mode for corporate laptops).

## 1. Scope & Explicit Non-Goals

### In Scope

- Domain & application contracts for actions, safe regex-validated parameters, argv template resolution (strictly no `sh -c`), `versionHash` computation, and Ed25519 run signing/verification.
- Convex `actions` and `actionRuns` tables and mutations enforcing 3-tier remote action authorization (ADR 0009).
- Long-running CLI daemon (`dev-mesh up`) integrating presence heartbeat, throttled telemetry, real-time subscription to `actionRuns` (`status === "queued"`), Ed25519 verification + nonce replay cache, `Bun.spawn` execution with timeout & bounded 16 KB E2EE output tail.
- Local host approval commands (`dev-mesh approve [<actionId>]`, `dev-mesh actions sync`, `dev-mesh run <device> <slug> [--param k=v]`, `dev-mesh status`).
- Full v0.1 Web/PWA UI in `apps/fullstack-fn-and-convex` using `@dev-mesh/web-ui` + StyleX + `@dev-mesh/tokens`:
  - **Nodes view** (live presence, CPU/RAM/GPU bars, capabilities, revoke button).
  - **Inbox view** (real-time E2EE feed, type filters, 1-click Copy / Pin / Delete / Trigger matching action, Paste & Send composer, secret warnings).
  - **Actions view** (actions grouped by host, parameter form + 1-tap Run, remote edit modal showing `pending_approval` badge, decrypted output tail drawer).
  - **Pairing / Link flow** (QR scanner & 8-char code entry, `navigator.storage.persist()` check, `guest` web-only session banner + 1-click sign-out wipe).
- Cleanup of leftover Todo CRUD / Postgres / Better Auth demo routes in `apps/fullstack-fn-and-convex` so v0.1 deploys cleanly with Convex only.

### Out of Scope (Deferred to Stage 4 / v0.2)

- Interactive `tmux` PTY terminal streaming (`xterm.js`).
- `tailscale serve` automation & Cloudflare Workers E2EE WebSocket Relay for `localhost` previews.
- `@dev-mesh/mcp` agent server.

## 2. File-by-File Implementation Plan

### Layer A — `packages/domain` & `packages/application`

- `packages/domain/src/schemas/action.ts`: `ActionParamSchema`, `ActionDefinitionSchema`, `ActionApprovalStatusSchema`, `ActionRunSchema`, `HostPolicySchema` (`{ trustOwners: boolean, maxConcurrentRuns: number, allowedCwdPrefixes: string[] }`).
- `packages/application/src/useCases/actionArgv.ts`:
  - `computeActionVersionHash(def)`: canonical `SHA-256` over `{ executable, argsTemplate, paramsSchema, cwd, timeoutMs }`.
  - `resolveActionArgv(def, params)`: validates every required parameter against its `RegExp(param.pattern)` (rejecting control chars `\0`, `\n`, `\r`), substitutes `{{name}}` strictly inside individual argv elements — **never produces a single shell string**.
- `packages/application/src/useCases/actionAuth.ts`:
  - `signActionRunRequest(signPrivKey, payload)` (`Ed25519`).
  - `verifyActionRunOnRunner({ run, localApprovedAction, ownerPublicKeys, seenNonces, nowMs })`: verifies signature, `|nowMs - run.issuedAt| <= 60_000`, unseen `nonce`, `run.actionVersionHash === localApprovedAction.versionHash`, and `cwd` inside `allowedCwdPrefixes`.
- `tests/actionSecurity.test.ts`: Injection attempts (`; rm -rf /`, `$(whoami)`, newlines, null bytes), stale timestamp (>60s), replayed nonce, tampered `actionVersionHash`, non-owner signer, and `--trust-owners` off vs on.

### Layer B — `packages/convex-api` (`@dev-mesh/convex-api`)

- `convex/schema.ts`: Add `actions` (`by_workspace_target`, `by_workspace_slug`) and `actionRuns` (`by_target_status`, `by_workspace_issuedAt`).
- `convex/actions.ts`:
  - `upsertFromHost` (runner/owner registering its own locally approved actions → `approved`).
  - `proposeRemoteEdit` (owner editing an action targeting another host → marks `pending_approval` unless target host later verifies `proposerSignature` under opt-in `--trust-owners`; parameter-only preset changes keep `approved`).
  - `setApprovalStatus` (only callable by the `targetDeviceId` itself!).
  - `list` / `remove`.
- `convex/actionRuns.ts`:
  - `trigger` (owner-only; rejects `guest` and `runner`; validates target device is non-revoked; stores signed run in `queued`).
  - `claim` / `complete` (only callable by `targetDeviceId`; enforces `outputCiphertext <= 24 KB` base64 budget for 16 KB plaintext tail).
  - `listRecent` (paginated per workspace or target device).

### Layer C — `apps/cli` (`@dev-mesh/cli`)

- `src/storage/policy.ts`: Local `~/.dev-mesh/policy.json` (sovereign host policy — never overwritten by Convex) + `~/.dev-mesh/actions.json` (local approved definitions & hashes).
- `src/runner/executor.ts`: Executes verified actions via `Bun.spawn([executable, ...argv], { cwd, stdout: "pipe", stderr: "pipe" })`, enforces `timeoutMs` with `SIGTERM` → `SIGKILL` grace window, captures rolling 16 KB ring buffer of output, encrypts tail with `workspaceKey`, and reports completion to Convex.
- `src/commands/up.ts`: Unified daemon entrypoint combining `@convex-dev/presence` keepalive, throttled telemetry loop, revocation listener (updates local `ownerPublicKeys` cache), and `actionRuns` queue consumer.
- `src/commands/approve.ts`: Interactive diff viewer showing `pending_approval` remote edits targeting this machine and writing approved hashes to `~/.dev-mesh/actions.json`.
- `src/commands/run.ts` & `src/commands/status.ts`: Trigger signed runs from CLI and stream/await status transitions; show live nodes table in terminal.

### Layer D — `apps/fullstack-fn-and-convex` (Web / PWA v0.1)

- `src/lib/keyStore.ts`: IndexedDB storage for `{ convexUrl, workspaceId, deviceId, deviceToken, role, workspaceKey, signPrivateKey }` + `navigator.storage.persist()` helper + complete wipe on sign-out (especially for `guest` sessions on `m5`).
- `src/lib/convexRuntime.ts`: Dynamic `ConvexReactClient` initialized from the stored `convexUrl` (supports both default hosted Convex and BYOC seamlessly in the browser).
- `src/routes/pair.tsx`: QR camera scanner + manual `XXXX-XXXX` code input + 4-digit SAS display + BYOC URL auto-extraction from QR payload.
- `src/routes/index.tsx` (**Nodes**): Live presence badges, CPU/RAM/GPU bars, capability pills, pairing modal (with QR + pending device approval & role selector), and 1-click Revoke.
- `src/routes/inbox.tsx` (**Inbox**): Real-time decrypted artifact feed, kind pills (`localhost_url`, `command`, `diff`, `code`, `error`, `url`), quick Copy / Pin / Delete, secret warning badge + TTL countdown, Paste & Send composer.
- `src/routes/actions.tsx` (**Actions**): Per-host action cards, parameter inputs validated live against `paramsSchema`, 1-tap signed Run (disabled with clear tooltip in `guest` mode), remote edit drawer with `pending_approval` state, and decrypted run output tail viewer.
- Remove legacy Todo CRUD demo routes/env dependencies from `apps/fullstack-fn-and-convex` and regenerate `src/env.generated.ts` via `bun run env:generate` (keeping `bun run env:check` green!).

## 3. Verification & Test Matrix

| Test Case                                                                               | Expected Behavior                                                                                          |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Trigger signed action from Pixel PWA targeting `goodspeed`                              | `goodspeed` verifies Ed25519 signature, runs `Bun.spawn`, returns exit code + E2EE 16 KB tail in real time |
| Tamper `actionRuns` row in Convex directly without valid owner Ed25519 signature        | Runner rejects run (`status = "rejected"`) and logs verification failure locally                           |
| Pass `suite="; touch /tmp/pwned"` into parameterized action                             | Rejected by regex validator; never spawned                                                                 |
| Remotely edit `executable` of an action on `goodspeed` from `kurapika` (default policy) | Marked `pending_approval`; runner refuses execution until `dev-mesh approve` is confirmed on `goodspeed`   |
| Open Web UI in `guest` role (e.g., work laptop `m5`)                                    | Can view nodes and manually send/copy inbox items; cannot approve pairing, edit actions, or trigger runs   |
| Run action producing 5 MB of stdout                                                     | Runner buffers only last 16 KB, encrypts, and writes a single bounded update to Convex                     |
| Kill network mid-run / timeout exceeded                                                 | Runner kills child process at `timeoutMs` and marks `timed_out` once reconnected                           |

## 4. v0.1 Release & Shareability Gate (Definition of Done)

- [ ] `bun run verify` exits `0` (lint, format, `env:check`, `web-ui` `dist/` build, typecheck, all Vitest + script tests).
- [ ] Cold-start onboarding test: fresh user runs `npx dev-mesh init` → scans QR on phone → sends clipboard item → triggers approved action in **< 60 seconds**.
- [ ] Real multi-machine dogfooding across `goodspeed` (Fedora) + `mini` (macOS) + `kurapika` (macOS) + `pixel-9-pro-xl` (Android PWA) + `m5` (`guest` web tab).
- [ ] README updated with 30-second Quickstart, BYOC deployment guide, and security model summary.
