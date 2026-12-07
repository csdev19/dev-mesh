# 04 — Monorepo Layers & Boundaries

Dev Mesh inherits the **DDD + Hexagonal Architecture** of `monorepo-template` (Bun + Turborepo + TypeScript + TanStack Start + Convex + StyleX + Varlock) and extends it with `@dev-mesh/crypto` and `@dev-mesh/cli`.

## Dependency Graph (Strict Inward Rule)

```text
                ┌──────────────────────┐
                │   @dev-mesh/domain   │  Pure Zod schemas, domain types,
                │  (0 runtime deps*)   │  port interfaces, classifier rules
                └──────────┬───────────┘
                           │
            ┌──────────────┼──────────────┐
            ▼                             ▼
┌──────────────────────┐       ┌──────────────────────┐
│  @dev-mesh/crypto    │       │ @dev-mesh/application│
│  WebCrypto Ed25519,  │       │ Pure use cases       │
│  X25519, AES-GCM     │       │ (pairing, inbox,     │
│  (WebCrypto only)    │       │  actions)            │
└──────────┬───────────┘       └──────────┬───────────┘
           │                              │
           └──────────────┬───────────────┘
                          ▼
        ┌─────────────────┴─────────────────┐
        │   Adapters & Delivery Surfaces    │
        ├───────────────────────────────────┤
        │ • packages/convex-api (Backend)   │
        │ • apps/cli (Bun daemon & CLI)     │
        │ • apps/fullstack-fn-and-convex    │
        │   (Web/PWA + @dev-mesh/web-ui +   │
        │    @dev-mesh/tokens)              │
        └───────────────────────────────────┘
```

_\*`@dev-mesh/domain` only depends on `zod` (and pure TS types)._

## Package Responsibilities

| Workspace                             | Package Name            | Responsibility                                                                                                                                                                                     | Must NEVER Import From                                              |
| ------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `packages/domain`                     | `@dev-mesh/domain`      | Zod schemas for devices, pairing, inbox items, actions, runs; content classifier & secret-scanner pure functions; `Result<T, E>` (`{ data, error }`)                                               | `crypto`, `application`, `convex-api`, `apps/*`                     |
| `packages/crypto`                     | `@dev-mesh/crypto`      | Pure WebCrypto primitives: keygen (`Ed25519`, `X25519`, `AES-256-GCM`), canonical JSON signing, sealed boxes, SAS derivation, `SHA-256` helpers                                                    | `application`, `convex-api`, `apps/*`, Node-only `fs`/native addons |
| `packages/application`                | `@dev-mesh/application` | Pure use-case orchestration (pairing handshake flow, inbox encryption/decryption pipeline, action signature validation & argv resolution)                                                          | `convex-api`, `apps/*`, platform-specific I/O                       |
| `packages/convex-api`                 | `@dev-mesh/convex-api`  | Convex schema, camelCase queries/mutations, `@convex-dev/presence`, `@convex-dev/rate-limiter`, scheduled TTL sweeps                                                                               | `apps/*`, `web-ui`                                                  |
| `apps/cli`                            | `@dev-mesh/cli`         | Bun CLI + daemon (`init`, `up`, `pair`, `join`, `clip`, `run`, `approve`, `revoke`, `status`), local credential/policy files (`~/.dev-mesh/`), OS clipboard/metrics collectors, `Bun.spawn` runner | `web-ui`, React                                                     |
| `apps/fullstack-fn-and-convex`        | Web / PWA app           | TanStack Start + React + StyleX dashboard (Nodes, Inbox, Actions), QR pairing UI, IndexedDB key store, PWA `manifest.webmanifest` + `Web Share Target`, `guest` web mode                           | CLI-only OS modules                                                 |
| `packages/web-ui` & `packages/tokens` | UI kit + tokens         | Shared shadcn-cssinjs (StyleX) components and Niway design tokens (`dist/` built before typecheck)                                                                                                 | `convex-api`, `apps/*`                                              |

## Legacy Template Boilerplate Cleanup Strategy

`monorepo-template`'s `fullstack-fn-and-convex` pattern ships with a Todo CRUD demo backed by `packages/infra-db` (Drizzle/Postgres) and `packages/infra-auth` (Better Auth). Because Dev Mesh v0.1 is **zero-account and 100% Convex**:

- **Stage 1** introduces Dev Mesh's domain, crypto, and Convex schema cleanly alongside or replacing the Todo demo routes without breaking `bun run verify`.
- **Stage 3** removes the unused Todo CRUD / Postgres / Better Auth runtime requirements from the web app once the Dev Mesh Nodes/Inbox/Actions routes are live (leaving `infra-db` / `infra-auth` dropped cleanly in a dedicated cleanup commit when no code imports them).

## Non-Negotiable Repository Gotchas (Check Before Every Commit)

1. **`bun run verify` is the single definition of green:** Runs `oxlint`, `oxfmt --check`, `env:check`, `turbo build`, `turbo check-types`, `turbo test`, and `test:scripts`. Lefthook runs it automatically on `pre-push`.
2. **Convex filenames MUST be camelCase (`[A-Za-z0-9_.]`):** Never create `pairing-sessions.ts` or `inbox-items.ts` under `packages/convex-api/convex/`. Use `pairingSessions.ts`, `inboxItems.ts`, `actionRuns.ts`.
3. **`packages/web-ui` builds to `dist/`:** Always run `bun run build --filter='@dev-mesh/*'` before `bun run check-types` after editing `web-ui`.
4. **Varlock env rules:** Never create `.dev.vars` or add `vars` blocks to `wrangler.jsonc`. Edit `.env.schema` and run `bun run env:generate`, committing `src/env.generated.ts`.
5. **StyleX CSS rules:** Keep all StyleX PostCSS `include` globs intact and place any global CSS inside `@layer reset` (never unlayered).
6. **Domain `Result<T, E>` shape:** Uses `{ data: T; error: null } | { data: null; error: E }`, not `{ success }`.
