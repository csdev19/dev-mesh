# Dev Mesh

**Dev Mesh** is a zero-account developer workspace network for pairing your own machines without central user accounts or SaaS lock-in:

- **Convex control plane** (`packages/convex-api`, `apps/fullstack-fn-and-convex`) — device registry, pairing handshakes, presence, and relay coordination.
- **E2EE Mesh Inbox & Clipboard-Connector** (`packages/crypto`, `apps/cli`) — end-to-end encrypted snippet, clipboard, and artifact exchange between paired devices.
- **Remote declared actions** — explicitly declared, least-privilege commands invoked across paired machines via `dev-mesh run`.
- **v0.2 data plane** — direct peer-to-peer / tunnel transport evolution on top of the signed & encrypted protocol contracts.

Built with TypeScript, Bun, Turborepo, Convex, TanStack Start, StyleX, and DDD + Hexagonal Architecture.

## Workspace Layout

### Apps

- `apps/fullstack-fn-and-convex` — TanStack Start + Convex web control-plane UI and Cloudflare Worker server functions
- `apps/cli` (`@dev-mesh/cli`) — Local device agent and `dev-mesh` CLI (`init`, `up`, `pair`, `join`, `clip`, `run`, `status`)

### Packages

- `packages/domain` (`@dev-mesh/domain`) — Pure domain constants, schemas, types, and repository interfaces
- `packages/crypto` (`@dev-mesh/crypto`) — Pure cryptographic contracts and E2EE primitives (zero runtime dependencies on apps or infra)
- `packages/application` (`@dev-mesh/application`) — Application use cases depending only on domain ports
- `packages/convex-api` (`@dev-mesh/convex-api`) — Convex schema and control-plane functions
- `packages/web-ui` (`@dev-mesh/web-ui`) — Shared React UI components (shadcn-cssinjs on StyleX; exports built `dist/`)
- `packages/tokens` (`@dev-mesh/tokens`) — Design tokens (StyleX tokens and shadcn CSS theme variables)
- `packages/infra-auth` (`@dev-mesh/infra-auth`) — Auth infrastructure adapter
- `packages/infra-db` (`@dev-mesh/infra-db`) — Drizzle database schema and repository adapters
- `packages/config` (`@dev-mesh/config`) — Shared TypeScript base configs

## Getting Started

```bash
bun install
# fill in apps/fullstack-fn-and-convex/.env (or .env.local) next to its .env.schema, or run `bun run env:pull`
bun run verify
bun run dev
```

## Scripts

- `bun run verify` — Full local/CI verification gate (`lint`, `oxfmt --check .`, `env:check`, package builds, `check-types`, `test`)
- `bun run dev` — Start workspace dev tasks via Turborepo
- `bun run dev:fullstack-convex` — Start `apps/fullstack-fn-and-convex`
- `bun run dev:convex` — Start Convex dev server (`@dev-mesh/convex-api`)
- `bun run build` — Build all apps and packages
- `bun run check-types` — Typecheck all workspaces
- `bun run test` — Run workspace and script tests
- `bun run lint` / `bun run format` — Lint (`oxlint`) and format (`oxfmt`)
- `bun run db:push` / `db:studio` / `db:generate` / `db:migrate` — Database operations

## Architecture

DDD + Hexagonal, layer-first packages. The dependency rule is strict:
`domain <- application <- infra-*`, `@dev-mesh/crypto` has zero runtime dependencies on apps or `infra-*`, and only outer apps (`apps/fullstack-fn-and-convex`, `apps/cli`) wire layers together. See [`CLAUDE.md`](CLAUDE.md) and [`.claude/architecture.md`](.claude/architecture.md).
