# Architecture Context

**Dev Mesh** is a zero-account developer workspace network (Convex control plane, E2EE Mesh Inbox /
Clipboard-Connector, remote declared actions, v0.2 data plane) built with DDD + Hexagonal
Architecture, TypeScript, Bun, and Turborepo.

> The general architecture knowledge (DDD + hexagonal, bounded contexts, repository pattern, Result
> types, dependency injection, schema-driven validation) lives in the
> [general-knowledge hub](https://github.com/csdev19/general-knowledge) — start at
> [architecture/](https://github.com/csdev19/general-knowledge/blob/main/architecture/README.md).
> This file only maps what is specific to _this project_.

## Shared packages (layer-first)

- `domain/` — Pure: Zod schemas, types, constants, repository interfaces (leaf, no deps)
- `crypto/` — Pure: cryptographic contracts and E2EE primitives (zero runtime deps on apps or infra)
- `application/` — Use cases (depend only on domain interfaces)
- `infra-db/` — Drizzle schemas, repositories, mappers, Neon client
- `infra-auth/` — Better Auth base config
- `convex-api/` — Convex control-plane schema and functions
- `web-ui/` — Shared React UI (shadcn-cssinjs on StyleX) — exports built `dist/`
- `tokens/` — Design tokens (StyleX tokens and shadcn CSS theme variables)
- `config/` — Shared tsconfig

**Dependency rule (strict):** `domain <- application <- infra-*`; `@dev-mesh/crypto` has zero runtime
dependencies on apps or `infra-*`; only outer apps wire layers together.

## Apps

- `apps/fullstack-fn-and-convex` — Web control-plane UI + Cloudflare Worker server functions
- `apps/cli` — Local device agent and `dev-mesh` CLI

See the [monorepo structure](https://github.com/csdev19/general-knowledge/blob/main/monorepos/monorepo-structure.md)
doc in the hub for the workspace / Turbo / catalog layout.
