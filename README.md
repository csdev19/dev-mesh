# Dev Mesh

Dev Mesh connects your own developer machines into a private workspace network. There are no user
accounts and no SaaS: you run the control plane yourself on [Convex](https://convex.dev), pair
devices with a short code or QR, and every message between them is end-to-end encrypted. The
control plane stores ciphertext and key metadata; it never sees plaintext.

What you can do today:

- send text or the clipboard from one machine to the encrypted **Mesh Inbox** of the others;
- see which devices are online and what they are doing;
- run **declared actions** on another machine, after a signature check and local approval;
- publish a local port or a tmux session to a browser over your tailnet or an encrypted relay.

## Quickstart

There is **no default hosted backend**: the CLI's `DEFAULT_CONVEX_URL` is `null`, so you must point
it at a Convex deployment you own (see the [BYOC guide](#byoc-guide)). The CLI is run from source in
this repo; `dev-mesh` below stands for `bun apps/cli/src/index.ts`.

```bash
bun install
bun run dev:convex                                   # Convex dev server; keep it running
dev-mesh init --convex https://<slug>.convex.cloud   # first device: creates the workspace
dev-mesh pair                                        # first device: opens a 5-minute pairing window
dev-mesh join <code> --convex https://<slug>.convex.cloud   # second device, with the code from pair
dev-mesh up                                          # run the device daemon (presence, queue)
echo "hello from laptop" | dev-mesh clip             # send text to the Mesh Inbox
dev-mesh inbox                                       # list decrypted items on the other device
dev-mesh status                                      # online devices and recent action runs
```

Instead of `--convex <url>` you can export `DEV_MESH_CONVEX_URL`. After `init` or `join`, the URL
is kept in the local credentials, so later commands do not need it. Local state lives in
`$HOME/.dev-mesh/`.

## BYOC guide

BYOC means "bring your own Convex". The control plane is a Convex project in your account.

1. **Create a Convex project.** Run `bun run dev:convex:setup` once to link
   `packages/convex-api` to a project (it runs `convex dev --configure --until-success`), or
   create one in the Convex dashboard and deploy the functions from `packages/convex-api/convex`.
   Note the deployment URL, `https://<slug>.convex.cloud`.
2. **Set the URL for the CLI.** Pass `--convex <url>` to `init` and `join`, or set
   `DEV_MESH_CONVEX_URL`. The URL is embedded in the pairing invite, so a joining device gets it
   from the code or link.
3. **Set the URL for the web app.** `apps/fullstack-fn-and-convex` declares `VITE_CONVEX_URL` in its
   `.env.schema`. Put the value in a git-ignored `.env.local` next to that file, or run
   `bun run env:pull`, then start the app with `bun run dev:fullstack-convex`.
4. **Deploy the relay only if you want Route 2** (below). Without it, the browser reaches your
   runner through `tailscale serve` (Route 1).

### Route 2: the relay (optional)

`apps/relay` is a Cloudflare Worker with one Durable Object per room. It forwards encrypted frames
between a runner and a browser that cannot reach each other directly. It is zero-knowledge: it
cannot read, forge or replay the traffic.

```bash
cd apps/relay
bunx wrangler login     # once, with a free Cloudflare account
bun run deploy          # varlock-wrangler deploy
```

Point the CLI and web app at the resulting `https://dev-mesh-relay.<you>.workers.dev`. The
limits are declared in `apps/relay/.env.schema` (Varlock, not `wrangler.jsonc`). Each one has a
default; to change one, set it in the git-ignored dotenv file next to that schema and deploy again.

| Variable                     | Default | Meaning                                                           |
| ---------------------------- | ------- | ----------------------------------------------------------------- |
| `RELAY_MAX_BYTES_PER_MINUTE` | 6000000 | Bandwidth one room may move per minute, both directions (bucket). |
| `RELAY_IDLE_TIMEOUT_MS`      | 300000  | Close a room after this long with no frame (close code 4408).     |
| `RELAY_MAX_FRAME_BYTES`      | 65536   | Largest WebSocket message forwarded; larger ones close with 1009. |

Environment rule: after editing `.env.schema`, run `bun run env:generate` in that app and commit
`src/env.generated.ts`. Never add a `.dev.vars` file or a `vars` block to `wrangler.jsonc`.

## Features by stage

The plans are in [`docs/plans`](docs/plans). Each stage builds on the previous one.

### Stage 1: pairing, E2EE and devices

- `init` creates a workspace; the device becomes its owner.
- `pair [--no-qr] [--role owner|runner|guest]` opens a 5-minute window and approves the joining
  device. The default role is `runner`.
- `join <code|link>` joins with the code. Both sides compare a short authentication string (SAS)
  before the join completes.
- `devices` lists the workspace devices. `revoke <deviceId> [--rotate]` removes a device (owner
  only); `--rotate` also rotates the workspace key.
- `rotate-key` rotates the workspace key (owner only); `sync-key` picks up a key the owner rotated.

### Stage 2: presence and Mesh Inbox

- `up` runs the device daemon: presence, telemetry and the queue of action runs.
- `status` shows online devices, their last telemetry and recent runs.
- `clip [--tag <project>] [--ttl <duration>] [--force]` sends piped text, or the clipboard, to the
  encrypted inbox. Secrets need a human `y` (or `--force`). Durations look like `30s`, `2m`, `1h`,
  `7d`, up to 30 days.
- `inbox [--limit <n>]` lists decrypted items. `inbox copy|pin|rm <id|index> [--stdout]` copies one
  to the clipboard (or stdout), pins it, or deletes it.
- The web app has an inbox page and a PWA share target (`share-target`), so a phone can send to the
  inbox from the share sheet.

### Stage 3: signed remote actions

Actions are commands that one machine declares and another may run. Each run is signed and checked
against the owner's trusted keys.

- `actions sync [--force]` publishes this machine's actions. `actions add <slug> --exe <path>
[--arg=<t> ...]`, `actions list` and `actions rm <slug>` manage them. `actions policy` shows the
  host policy.
- `approve [<actionId|slug>]` reviews remote edits to this machine's actions as a diff, then
  approves them.
- `trust <deviceId>` pins another owner device's signing key here, after you compare its
  fingerprint. Runs from untrusted devices are refused.
- `run <device> <slug> [--param k=v ...] [--wait]` triggers an approved action on another device
  (owner only). `--wait` prints the output.
- The authorization model has three tiers; see [ADR 0009](docs/adr/0009-three-tier-remote-action-authorization.md).
- The host policy lives in `~/.dev-mesh/policy.json` on each machine and is sovereign: the
  machine's owner decides what runs there, whatever the web app or another device asks for.

### Stage 4: data plane (implemented on this branch, not yet proven on real devices)

- `expose <port> [--label <text>] [--tag <project>] [--path </name>] [--allow-privileged]`
  publishes a local port at an `https://` URL on your tailnet through Tailscale Serve (never
  Funnel), and lists it in the web app.
- `unexpose <port>` or `unexpose --all` stops publishing.
- `sessions [--local]` lists the tmux sessions and previews that devices advertise. `--local`
  shows this machine's sessions and what the policy allows.
- **Browser terminal:** the web app attaches to a tmux session over Tailscale Serve (Route 1) or
  the E2EE relay (Route 2). Sessions are off until `~/.dev-mesh/policy.json` enables them:

  ```json
  { "dataPlane": { "enabled": true, "allowPty": true, "allowedSessions": ["my-session"] } }
  ```

- **MCP server:** `@dev-mesh/mcp` (`packages/mcp`, binary `dev-mesh-mcp`) lets AI coding agents
  use the mesh. Its tools are `mesh_list_nodes`, `mesh_inbox_list`, `mesh_inbox_send` and
  `mesh_run_action`. See [`packages/mcp/README.md`](packages/mcp/README.md).

The v0.2 plan is a draft until the Graduation Gate is met: v0.1 must be in daily use on real
machines for at least two weeks ([plan 04](docs/plans/04-stage-4-v02-data-plane.md),
[ADR 0006](docs/adr/0006-split-plane-convex-and-data-plane.md)).

## Security model

- **End-to-end encryption.** Devices derive keys during pairing and exchange encrypted messages
  (AES-256-GCM). The control plane and the relay carry ciphertext only.
- **Verified pairing.** Both devices show a short authentication string (SAS) that must match
  before a join completes.
- **Signed actions, local approval.** A remote run needs a signature from a trusted owner key and
  must pass the host's policy. Remote edits to actions wait for `approve` on the host.
- **Host policy is sovereign.** `~/.dev-mesh/policy.json` decides which actions and sessions a
  machine offers. Nothing outside the machine overrides it.
- **Argument-vector execution.** Actions run as a program plus argv, never through a shell string.
- **Tailscale Serve only.** Exposed ports use `tailscale serve`, never Funnel, so they stay on
  your tailnet.
- **Zero-knowledge relay.** The relay forwards opaque bytes; see the threat model in
  [`apps/relay/README.md`](apps/relay/README.md).
- Design records: [ADR 0007](docs/adr/0007-zero-account-qr-pairing-and-e2ee.md) (pairing and E2EE),
  [ADR 0008](docs/adr/0008-quick-send-inbox-over-background-clipboard.md) (inbox instead of
  background clipboard sync), [ADR 0009](docs/adr/0009-three-tier-remote-action-authorization.md)
  (remote actions).

### Known limitations

- The pairing code carries about 40 bits. It is rate limited and expires after a short time, but
  it is not a strong secret on its own; the SAS check is what protects the join.
- `tokenHash` is a bearer credential: whoever holds the token can act as that device until it is
  revoked.
- Inbox ciphertext does not yet bind the item id.
- Nothing has been verified end to end on real devices, on Cloudflare, or on Tailscale. The test
  suites cover the logic and a local tmux PTY smoke test.

## Workspace layout

Apps:

- `apps/cli` (`@dev-mesh/cli`): the `dev-mesh` CLI and local device agent.
- `apps/relay` (`@dev-mesh/relay`): Route 2 Cloudflare Worker with the `MeshRelayRoom` Durable Object.
- `apps/fullstack-fn-and-convex`: TanStack Start web app (inbox, actions, pairing, sessions,
  share target) that runs on Cloudflare Workers and reads Convex.

Packages:

- `packages/domain` (`@dev-mesh/domain`): pure constants, schemas, types and repository interfaces.
- `packages/crypto` (`@dev-mesh/crypto`): pure E2EE primitives with no runtime dependencies.
- `packages/application` (`@dev-mesh/application`): use cases that depend only on domain ports and
  crypto.
- `packages/convex-api` (`@dev-mesh/convex-api`): Convex schema and control-plane functions.
- `packages/mcp` (`@dev-mesh/mcp`): MCP server for AI agents.
- `packages/web-ui` (`@dev-mesh/web-ui`): shared React components; exports the built `dist/`.
- `packages/tokens` (`@dev-mesh/tokens`): design tokens for StyleX and shadcn.
- `packages/config` (`@dev-mesh/config`): shared TypeScript base configs.

## Scripts

Run from the repo root:

- `bun run dev` runs every workspace's `dev` task through Turborepo.
- `bun run dev:convex` starts the Convex dev server; `bun run dev:convex:setup` links it to a
  project first.
- `bun run dev:fullstack-convex` starts the web app.
- `bun run build` and `bun run build:no-cache` build all workspaces (the second ignores the cache).
- `bun run check-types` typechecks all workspaces.
- `bun run test` runs the workspace tests and the script tests; `test:unit`, `test:web` and
  `test:scripts` run subsets.
- `bun run lint`, `bun run format` and `bun run check` run oxlint, oxfmt, or both.
- `bun run verify` is the full gate: lint, format check, env check, builds, types and tests.
- `bun run env:pull` and `bun run env:check` manage environment files through Varlock.

## Architecture

DDD and hexagonal architecture, one folder per layer. The dependency rule is strict:
`domain <- application`, `@dev-mesh/crypto` has no runtime dependencies, and only the outer apps
(`apps/cli`, `apps/relay`, `apps/fullstack-fn-and-convex`) and `packages/convex-api` wire the layers
to real infrastructure. See [`CLAUDE.md`](CLAUDE.md), [`.claude/architecture.md`](.claude/architecture.md)
and the [architecture docs](docs/architecture/README.md).
