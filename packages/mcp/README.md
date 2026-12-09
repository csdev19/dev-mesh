# @dev-mesh/mcp

A local **stdio MCP server** that lets coding agents (Claude Code, Codex, Cursor, T3 Code) use your
Dev Mesh. It runs on your machine with this device's credentials and talks to your Convex control
plane. It does **not** weaken the 3-tier action authorization (ADR 0009): it can only queue runs of
actions a human already approved on the target host, and the host re-verifies every run.

> Status: not published to npm yet. Until it is, build it (`bun run build` in this package) and use
> the "from a checkout" form below instead of `bunx dev-mesh-mcp`.

## Tools

| Tool              | Inputs                                                                  | What it does                                                                                     |
| ----------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `mesh_list_nodes` | `includeOffline?: boolean`                                              | Online nodes with role, capabilities and latest telemetry (CPU, memory, GPU, active runs).       |
| `mesh_inbox_list` | `limit?: 1-50` (default 10), `cursor?: string`                          | Decrypted Mesh Inbox items, newest first. Items that look like secrets are hidden by default.    |
| `mesh_inbox_send` | `text`, `title?`, `repo?`, `branch?`, `confirmed?: boolean`             | Sends an encrypted item. A secret is refused unless `confirmed: true`, then it expires in 2 min. |
| `mesh_run_action` | `device` (id or name), `slug`, `params?: {k: v}`, `waitSeconds?: 0-120` | Queues a signed run of an approved action; optionally waits and returns the output tail.         |

Errors come back as `isError` results with `{"error":{"code","message"}}`. Codes: `UNAUTHORIZED`,
`READ_ONLY`, `RUN_DISABLED`, `POLICY_DENIED`, `DEVICE_NOT_FOUND`, `DEVICE_AMBIGUOUS`,
`ACTION_NOT_FOUND`, `ACTION_PENDING_APPROVAL`, `ACTION_REJECTED`, `INVALID_PARAMS`,
`INVALID_INPUT`, `SECRET_CONFIRMATION_REQUIRED`, `DEVICE_REVOKED`, `CONTROL_PLANE_ERROR`.

## Safety model

The model driving the server may be prompt-injected, so the server is built to be safe even then.

- **Credentials.** Read from `<home>/.dev-mesh/credentials.json`, with the CLI's rules: refused when
  group or others can read it (`chmod 600`), validated with the same schema. `<home>` is
  `$DEV_MESH_HOME`, else `$HOME`. (The CLI only honours `$HOME`; set both to the same folder to
  share one identity.) No key, token or the bearer hash is ever put in tool output or errors.
- **Owner only.** `mesh_run_action` returns `UNAUTHORIZED` for a `runner` or `guest` credential
  without calling Convex. The control plane and the host enforce the same rule again.
- **Approved actions only.** The action's catalog row must be `approved` on the target. A pending
  action returns `ACTION_PENDING_APPROVAL`; a human must run `dev-mesh approve` on that host.
- **Same parameter rules as the CLI.** Parameters go through `resolveActionArgv` (declared names,
  regex, length, no leading dash, no control characters). Nothing is run through a shell.
- **Fail-closed policy.** Running is **disabled** until you create `~/.dev-mesh/mcp-policy.json`.
  A missing, unreadable, mistyped or group/other-writable policy file also disables running. The
  file is read on every call, so edits apply without a restart.
- **Secrets in the inbox.** `mesh_inbox_send` refuses text the secret scanner flags unless
  `confirmed: true`; a confirmed secret always gets the 2-minute lifetime. `mesh_inbox_list` hides
  flagged items unless your policy sets `revealInboxSecrets`.
- **Output hygiene.** Control, escape and bidi characters in anything that came from Convex or
  another device are replaced by visible `\u{hex}` escapes. Results are capped at 16 KB and the
  inbox list at 50 items. Inbox content and command output are labelled as untrusted data.
- **Read-only mode.** `--read-only` or `DEV_MESH_MCP_READONLY=1` does not register the send and run
  tools at all.

### `~/.dev-mesh/mcp-policy.json`

You write this file; the server never does. Keep it `chmod 600`.

```json
{
  "allowedSlugs": ["run-tests", "build"],
  "allowedDevices": ["goodspeed"],
  "readOnly": false,
  "revealInboxSecrets": false
}
```

| Field                | Meaning                                                                              |
| -------------------- | ------------------------------------------------------------------------------------ |
| `allowedSlugs`       | Only these slugs may run. Omitted: any approved slug. `[]`: none.                    |
| `allowedDevices`     | Only these devices (id or name; ids are unambiguous) may be targeted. Omitted: any.  |
| `readOnly`           | `true` disables `mesh_inbox_send` and `mesh_run_action`. Default `false`.            |
| `revealInboxSecrets` | `true` lets `mesh_inbox_list` return text that looks like a secret. Default `false`. |

Unknown keys make the whole file invalid (so a typo disables running instead of widening it).
An empty `{}` enables running of any approved action on any device; prefer an explicit allowlist.

> An agent that can write files as your user could create this file. Keep your MCP client's
> per-call approval on for `mesh_run_action` (it is marked destructive and open-world so clients
> ask by default), and do not give an untrusted agent a shell on this machine.

## Install in your agent

Pair this machine first (`dev-mesh init` / `dev-mesh join`), then register the server.

**Claude Code**

```sh
claude mcp add dev-mesh -- bunx dev-mesh-mcp
# read-only:
claude mcp add dev-mesh -- bunx dev-mesh-mcp --read-only
```

**Codex** (`~/.codex/config.toml`, or `codex mcp add dev-mesh -- bunx dev-mesh-mcp`)

```toml
[mcp_servers.dev-mesh]
command = "bunx"
args = ["dev-mesh-mcp"]
```

**Cursor** (`~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project)

```json
{
  "mcpServers": {
    "dev-mesh": { "command": "bunx", "args": ["dev-mesh-mcp"] }
  }
}
```

**T3 Code** drives Claude Code or Codex sessions: register the server with the agent you run there,
using one of the configs above. (Not verified against a live T3 Code session yet.)

**From a checkout, until it is published**

```sh
bun install && bun run --cwd packages/mcp build
claude mcp add dev-mesh -- node /abs/path/to/dev-mesh/packages/mcp/dist/bin.mjs
```

Set `DEV_MESH_HOME` in the client's `env` block to use another identity folder.

## Development

```sh
bun run test         # unit tests (in-memory MCP transport) + end-to-end against convex-test
bun run check-types
bun run build
```

`src/controlPlane.ts` is a deliberately small Convex adapter (devices, presence, inbox, action
catalog, run trigger and listing) so the server cannot approve, propose, claim or complete
anything. It mirrors `apps/cli/src/transport/convexControlPlane.ts`; the CLI, web and MCP adapters
should be deduplicated into one shared package later.
