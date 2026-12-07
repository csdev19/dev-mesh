# Development Rules

**Dev Mesh** is a zero-account developer workspace network monorepo (DDD + Hexagonal Architecture,
TypeScript, Bun, Turborepo, Convex, TanStack Start, StyleX).

## Knowledge lives in the hub, not here

Reusable, product-agnostic knowledge is **not** duplicated in this file — it lives in the
[general-knowledge hub](https://github.com/csdev19/general-knowledge). Key topics (don't
re-document them here):

- **Feature workflow** — [MVP first, then refactor](https://github.com/csdev19/general-knowledge/blob/main/conventions/mvp-first-then-refactor.md).
- **Architecture & the dependency rule** — [architecture/](https://github.com/csdev19/general-knowledge/blob/main/architecture/README.md)
  (`domain <- application <- infra-*`; `infra-*` naming convention; import rules).
- **Convex (realtime pattern)** — [convex/](https://github.com/csdev19/general-knowledge/blob/main/convex/README.md)
  (client connection, Better Auth hosted in Convex, pinned SDK versions).
- **web-ui `dist/` build strategy** — [web/web-ui-package.md](https://github.com/csdev19/general-knowledge/blob/main/web/web-ui-package.md).
- **Cloudflare Wrangler & env config** — [monorepos/wrangler-env-config.md](https://github.com/csdev19/general-knowledge/blob/main/monorepos/wrangler-env-config.md).

## Package Import Rules

- `domain` (`@dev-mesh/domain`) never imports from `application`, `infra-*`, or any app.
- `crypto` (`@dev-mesh/crypto`) is pure and has **zero runtime dependencies** on apps or `infra-*`.
- `application` (`@dev-mesh/application`) never imports from `infra-*` (uses domain interfaces).
- `infra-*` (`@dev-mesh/infra-auth`, `@dev-mesh/infra-db`) never imports from `application`.
- `apps/cli` (`@dev-mesh/cli`) is an outer app layer: it wires `@dev-mesh/domain`, `@dev-mesh/crypto`,
  and local device/relay adapters, and must never be imported by any package.
- `apps/fullstack-fn-and-convex` is an outer app layer: it wires web UI, server functions, and
  Convex control-plane bindings, and must never be imported by any package.

## Project-specific rules

- **Skill Configuration:** Skills in `.claude/skills/` may have a **Configuration** table with paths
  (e.g. `DOCS_BASE`). If a skill's configured path no longer matches the actual project path, update
  the skill's Configuration table directly so future sessions don't re-discover it.
- **Env / Varlock (sharp gotcha):** every Cloudflare app owns a committed `.env.schema`, read by
  Varlock (`docs/adr/0005-varlock-for-environment-config.md`). Varlock, not Wrangler, reads the
  dotenv files: `.env`, then `.env.local` (the later one wins), next to each app's
  `wrangler.jsonc`; `process.env` beats both. NEVER create a `.dev.vars` file (Varlock refuses to
  run when one exists) and NEVER add a `vars` / `[vars]` / `[env.*]` block to `wrangler.jsonc`: it
  would drift from the schema. Deploy with `varlock-wrangler deploy` (the `deploy` scripts do); a
  bare `wrangler deploy` ships a Worker without `__VARLOCK_ENV` and the first `ENV` read throws.
  Vite apps use `varlockCloudflareVitePlugin` instead of `cloudflare()` (never both); client code
  reads `ENV.X` (not `import.meta.env`) so `@public` values are inlined. Wrangler is pinned in the
  root catalog; keep `compatibility_date` current, and run `bunx varlock-wrangler types` in that app
  after editing one (wrapped as `wrangler:types` if present).
- **`src/env.generated.ts` is generated and committed (sharp gotcha):** after editing an app's
  `.env.schema`, run `bun run env:generate` in that app and commit the result. Never edit it by
  hand. `bun run env:check` (part of `verify`) regenerates every app's file and fails when it
  differs; it needs no dotenv file or secret. oxlint and oxfmt skip these files on purpose.
- **No lifecycle scripts — `bun install` never downloads or compiles (sharp gotcha):** there is no
  `postinstall` anywhere in the monorepo. Keep installs side-effect free and use explicit setup
  scripts when external binaries or codegen are required.
- **`bun run verify` is the one definition of green:** lint, format check, `env:check`, package
  builds (`bun run build --filter='@dev-mesh/*'`), type-check, and tests. Lefthook pre-push runs
  it, and CI workflows are `workflow_dispatch` for rehearsing changes in a clean environment. Change
  the checks in `verify`, never in one caller.
- **Convex file names are camelCase only (sharp gotcha):** every file and directory under `convex/`
  (except `_generated/`) is bundled and must match `[A-Za-z0-9_.]`. A hyphen (`employee-events.ts`,
  `_lib/my-helper.ts`) passes tsc, lint, and Vitest but fails the first `convex dev` push with
  `InvalidConfig: Invalid module path`. `packages/convex-api/tests/modulePaths.test.ts` enforces
  it in `bun run verify`. Reasoning in the hub:
  [convex/](https://github.com/csdev19/general-knowledge/blob/main/convex/README.md).
- **StyleX: every app's PostCSS `include` must cover `web-ui` and `tokens` (sharp gotcha):** each
  web app's `postcss.config.cjs` lists `../../packages/web-ui/src/components/**/*.tsx`,
  `../../packages/web-ui/src/lib/**/*.stylex.ts`, and `../../packages/tokens/stylex/*.stylex.ts`.
  Drop the `lib` glob and the `defineConsts` that registry components read are never compiled:
  their rules point at undefined variables, and buttons and inputs render unstyled, while build,
  type-check and tests stay green. A new web app copies these globs. Reasoning in
  `docs/adr/0004-stylex-and-shadcn-cssinjs-for-web-styling.md`.
- **Global CSS goes inside `@layer` (sharp gotcha):** the StyleX PostCSS plugin writes its rules
  into CSS layers, and unlayered CSS beats every layer. A plain global rule (`a { color: inherit }`,
  `* { border-color }`) silently overrides component styles. Put base rules in the `reset` layer of
  `packages/web-ui/src/styles.css`, which is declared before StyleX's layers.
- **Do not re-run `shadcn add` over an existing `web-ui` component:** the registry files in
  `packages/web-ui/src/components/ui` are vendored and carry our fixes, so regenerating one
  overwrites them. Add new components with
  `bunx shadcn@latest add https://shadcn-cssinjs.com/r/<name>.json`, and diff before replacing an
  existing one. Their upstream MIT license sits in that folder's `LICENSE`; keep it.
- **`web-ui` needs `dist/`:** `@dev-mesh/web-ui` exports point to built files, and `dist/` is NOT
  committed — a fresh clone has none. Run `bun run build --filter='@dev-mesh/*'` before
  `bun run check-types`, or the apps that import `web-ui` fail with "Cannot find module". CI already
  builds packages first. Rebuild after editing `web-ui` components.

## Common Commands

- `bun run verify` — Run full lint, format check, env check, package builds, type-check, and tests
- `bun run dev:fullstack-convex` — Start the TanStack Start + Convex web app
- `bun run dev:convex` — Start Convex dev deployment (`@dev-mesh/convex-api`)
- `bun run db:push` — Push Drizzle schema to DB (run from monorepo root, NOT from `packages/infra-db/`). The `db:*` scripts wrap `varlock run --path apps/fullstack-fn-and-convex/ --filter=DATABASE_URL`
- `bun run db:studio` — Open Drizzle Studio to inspect DB
- `bun run env:pull [--app=apps/<name>]` — Generate that app's local dotenv file from Infisical `dev` (refuses `--env=prod`; never writes `.env.local`)
