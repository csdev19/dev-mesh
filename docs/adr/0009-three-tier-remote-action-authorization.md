# ADR 0009 — Three-tier authorization for Convex-synced remote actions (no arbitrary cloud RCE)

- **Status:** proposed
- **Date:** 2026-12-07
- **Applies to:** `packages/domain`, `packages/crypto`, `packages/convex-api`, `apps/cli`, `apps/fullstack-fn-and-convex`
- **Architecture:** [02 — Security & Cryptography Model](../architecture/02-security-and-crypto.md)

## Context

Users want to see, organize, and edit machine actions (e.g., running test suites, triggering Ollama models, restarting dev tasks) from Convex and from their phone or laptop. However, allowing any remote edit in Convex to immediately alter and execute arbitrary shell strings on a developer's workstation turns a cloud database compromise — or a stolen mobile token — into full **Remote Code Execution (RCE)** with the user's host privileges.

Additionally, generic cross-machine distributed compute (`mesh run --requires gpu -- bun test`) frequently fails in practice due to environment drift (`arm64` vs `x86_64`, missing `.env`, untracked files, native `node_modules`).

## Decision

1. **Actions are host-bound and declared as structured `argv` templates (never `sh -c`):**
   - Each action targets a specific runner machine and specifies `{ executable, argsTemplate, paramsSchema, cwd, timeoutMs }`.
   - The runner executes strictly via `Bun.spawn([executable, ...resolvedArgs])`, eliminating shell metacharacter injection.
2. **Convex holds the synchronized catalog, while the runner host enforces a 3-tier authorization gate:**
   - **Tier 1 — Parameterized presets (instant remote edit):** Once a host approves an action template locally, `owner` devices can freely create presets and supply parameter values validated against strict regex patterns in `paramsSchema` without re-approval.
   - **Tier 2 — Remote command/cwd edits require local approval (default):** Editing `executable`, static `argsTemplate`, `paramsSchema`, or `cwd` from another machine sets `approvalStatus = "pending_approval"`. The target host shows the exact diff (`dev-mesh approve <actionId>`) and refuses runs until approved locally.
   - **Tier 3 — Opt-in Owner-Signed edits (`--trust-owners`):** Only when explicitly enabled in the host's local `~/.dev-mesh/policy.json` (never writable from Convex), the host accepts remote action edits carrying a valid `Ed25519` signature from an approved `owner` device.
3. **Every `actionRun` is end-to-end signed (`Ed25519`) and replay-protected:**
   - The triggering `owner` device signs `{ workspaceId, runId, actionId, actionVersionHash, resolvedParams, issuedAt, nonce }`.
   - The runner verifies the signature against its locally cached `owner` public keys, checks timestamp freshness (`<= 60s`), rejects duplicate nonces, and verifies `actionVersionHash` matches the locally approved definition before spawning.
4. **Work laptops (`guest`) never run the daemon and cannot trigger actions.**

## Alternatives rejected

- **Free-form `mesh run <host> -- "<arbitrary shell command>"` via Convex:** Unacceptable RCE blast radius if Convex or a bearer token is compromised.
- **Purely local static `mesh.json` with zero remote visibility/editing:** Too rigid when organizing buttons, descriptions, or safe parameter presets from a laptop or phone.
- **Transparent cross-arch build scheduler (`--requires gpu` auto-syncing repos):** Brittle across macOS ARM64 / Linux x86_64; deferred until repeatable container/repo sync is actually needed.

## Consequences

- Users get convenient Convex-synced action management and mobile 1-tap triggers without turning Convex into an RCE backdoor.
- Ad-hoc exploratory shell work belongs in real interactive `tmux` sessions (v0.2 Data Plane) rather than arbitrary unsigned cloud commands.
