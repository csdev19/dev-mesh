#!/usr/bin/env bun
/// <reference types="@types/bun" />
/**
 * Interactive customization script for the monorepo template.
 *
 * Usage: bun run customize
 *
 * Asks for architecture pattern, optional features, and project name,
 * then removes everything you don't need and renames the project.
 *
 * Target: < 30 seconds for full customization.
 */

import { existsSync, rmSync, readdirSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Pattern =
  | "client-server-elysia"
  | "client-server-hono"
  | "server-only-hono"
  | "fullstack-fn-only"
  | "fullstack-fn-and-convex"
  | "desktop-local-first";

interface PatternConfig {
  label: string;
  keep: string[];
  /**
   * The mobile app this pattern pairs with (the other mobile variants are always removed).
   * `null` for backend-only patterns: both mobile variants go and the prompt is skipped.
   */
  mobileApp: string | null;
  /**
   * Packages no app in this pattern wires up. Defaults to `UNUSED_PACKAGES`; a pattern
   * that actually consumes one of them (e.g. backend-only keeps `i18n` for email and
   * push copy) narrows the list.
   */
  unusedPackages: string[];
  remove: string[];
  scriptsRemove: string[];
  catalogRemove: string[];
  dbAppDir: string;
  ciAppDir: string;
  ciNeedsBackend: boolean;
  ciBackendDir: string | null;
  ciBuildEnv: Record<string, string>;
  ciDeployVars: string[];
  ciDeploySecrets: string[];
  /**
   * How this pattern ships. "cloudflare" generates deploy-production.yml (a
   * Worker deploy on a push to `production`); "desktop-release" has no server to
   * deploy — the app ships through its tag-triggered release-desktop-*.yml,
   * which is a committed file rather than generated.
   */
  deploy: "cloudflare" | "desktop-release";
  /**
   * Source edits this pattern needs beyond deleting directories — e.g. dropping a
   * dependency whose catalog entry the pattern removes. Runs before the rename, so
   * write `@monorepo-template` imports and let the rename step translate them.
   */
  postProcess?: () => Promise<void>;
}

// ---------------------------------------------------------------------------
// Shared catalog groups
// ---------------------------------------------------------------------------

const ELYSIA_CATALOG = ["elysia", "@elysiajs/eden", "@elysiajs/cors"];
const HONO_ORPC_CATALOG = [
  "hono",
  "@orpc/contract",
  "@orpc/server",
  "@orpc/openapi",
  "@orpc/client",
  "@orpc/openapi-client",
  "@orpc/tanstack-query",
];
const CONVEX_CATALOG = ["convex", "@convex-dev/react-query"];

// Scripts that no longer reference valid apps (legacy cleanup)
const DEAD_SCRIPTS = ["dev:web", "dev:server"];

// The two mobile variants: `mobile` (for the non-Convex stacks) and `mobile-convex`
// (Expo + Better-Auth-in-Convex). A pattern keeps its own via `mobileApp`; the other is
// always removed. `convex-auth-api` is only used by `mobile-convex`.
const MOBILE_APPS = ["apps/mobile", "apps/mobile-convex"];

// Packages no web/fullstack pattern wires up today (weeds). Patterns override via
// `unusedPackages` when they genuinely consume one. Both desktop apps consume BOTH,
// so keeping either rescues them from this list — see `survivingUnusedPackages`.
const UNUSED_PACKAGES = ["packages/i18n", "packages/tokens"];

// The two desktop runtimes. At most one survives customization: it is optional in
// every pattern (like mobile and docs) and the whole point of `desktop-local-first`.
// See docs/adr/0002-desktop-tauri-alongside-electron.md.
type DesktopRuntime = "electron" | "tauri";

interface DesktopApp {
  dir: string;
  /**
   * Marker of this app's block in lefthook.yml (`# >>> <marker>` … `# <<< <marker>`),
   * removed with the app. `null` when the app has no hook job of its own.
   */
  hookMarker: string | null;
  /** Shown in prompts and the plan. */
  label: string;
  /** Committed (not generated) workflows that only make sense with this app. */
  workflows: string[];
  /** Root scripts that filter this app; turbo errors on a filter matching nothing. */
  scripts: string[];
}

const DESKTOP_APPS: Record<DesktopRuntime, DesktopApp> = {
  electron: {
    dir: "apps/desktop-electron",
    hookMarker: null,
    label: "Electron (electron-vite, node:sqlite in the main process)",
    workflows: [
      ".github/workflows/ci-desktop-electron.yml",
      ".github/workflows/release-desktop-electron.yml",
    ],
    // No `postinstall`: the app's own `electron:install` fetches the binary from the
    // paths that need it (dev, packaging, release). See the CLAUDE.md gotcha.
    scripts: ["dev:desktop-electron", "test:desktop-electron"],
  },
  tauri: {
    dir: "apps/desktop-tauri",
    // The pre-push `verify-rust` job, which runs the app's Rust checks.
    hookMarker: "desktop-tauri",
    label: "Tauri (Rust core owns SQLite, use cases run in the webview)",
    workflows: [
      ".github/workflows/ci-desktop-tauri.yml",
      ".github/workflows/release-desktop-tauri.yml",
    ],
    scripts: ["dev:desktop-tauri", "test:desktop-tauri", "bundle:desktop-tauri"],
  },
};

const DESKTOP_RUNTIMES = Object.keys(DESKTOP_APPS) as DesktopRuntime[];

function isDesktopRuntime(value: string): value is DesktopRuntime {
  return (DESKTOP_RUNTIMES as string[]).includes(value);
}

/**
 * `unusedPackages` minus anything a desktop app needs. Both renderers import
 * `tokens` for their stylesheet and `i18n` for the UI and the tray, so removing
 * them as "weeds" would break a kept desktop app.
 */
function survivingUnusedPackages(config: PatternConfig, keepDesktop: boolean): string[] {
  if (!keepDesktop) return config.unusedPackages;
  return config.unusedPackages.filter((p) => p !== "packages/i18n" && p !== "packages/tokens");
}

// Frontend build tooling — dead weight in a backend-only pattern.
const WEB_TOOLING_CATALOG = [
  // Only web apps and web-ui compile StyleX to CSS. @stylexjs/stylex and the Babel plugin stay:
  // packages/tokens depends on them and survives in patterns that keep a desktop app.
  "@stylexjs/postcss-plugin",
  "@vitejs/plugin-react",
  "vite",
  "@orpc/client",
  "@orpc/openapi-client",
  "@orpc/tanstack-query",
];

// ---------------------------------------------------------------------------
// Pattern Configurations
// ---------------------------------------------------------------------------

const PATTERNS: Record<Pattern, PatternConfig> = {
  "client-server-elysia": {
    label: "Client-Server Elysia (apps/web-elysia + apps/server-elysia)",
    keep: ["apps/web-elysia", "apps/server-elysia"],
    mobileApp: "apps/mobile",
    unusedPackages: UNUSED_PACKAGES,
    remove: [
      "apps/web-hono",
      "apps/server-hono",
      "apps/fullstack-fn-only",
      "apps/fullstack-fn-and-convex",
    ],
    scriptsRemove: [
      ...DEAD_SCRIPTS,
      "dev:web-hono",
      "dev:server-hono",
      "dev:fullstack-fn",
      "dev:fullstack-convex",
      "dev:convex",
      "dev:convex:setup",
      "generate:convex-jwt-keys",
    ],
    catalogRemove: [...HONO_ORPC_CATALOG, ...CONVEX_CATALOG],
    dbAppDir: "apps/server-elysia",
    ciAppDir: "apps/web-elysia",
    ciNeedsBackend: true,
    ciBackendDir: "apps/server-elysia",
    ciBuildEnv: {
      VITE_SERVER_URL: "https://placeholder.example.com",
      DATABASE_URL: "postgresql://placeholder:placeholder@localhost:5432/placeholder",
      BETTER_AUTH_SECRET: "placeholder-secret-for-build-validation",
    },
    ciDeployVars: ["VITE_SERVER_URL"],
    ciDeploySecrets: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
    deploy: "cloudflare",
  },
  "client-server-hono": {
    label: "Client-Server Hono + oRPC (apps/web-hono + apps/server-hono)",
    keep: ["apps/web-hono", "apps/server-hono"],
    mobileApp: "apps/mobile",
    unusedPackages: UNUSED_PACKAGES,
    remove: [
      "apps/web-elysia",
      "apps/server-elysia",
      "apps/fullstack-fn-only",
      "apps/fullstack-fn-and-convex",
    ],
    scriptsRemove: [
      ...DEAD_SCRIPTS,
      "dev:web-elysia",
      "dev:server-elysia",
      "dev:fullstack-fn",
      "dev:fullstack-convex",
      "dev:convex",
      "dev:convex:setup",
      "generate:convex-jwt-keys",
    ],
    catalogRemove: [...ELYSIA_CATALOG, ...CONVEX_CATALOG],
    dbAppDir: "apps/server-hono",
    ciAppDir: "apps/web-hono",
    ciNeedsBackend: true,
    ciBackendDir: "apps/server-hono",
    ciBuildEnv: {
      VITE_SERVER_URL: "https://placeholder.example.com",
      DATABASE_URL: "postgresql://placeholder:placeholder@localhost:5432/placeholder",
      BETTER_AUTH_SECRET: "placeholder-secret-for-build-validation",
    },
    ciDeployVars: ["VITE_SERVER_URL"],
    ciDeploySecrets: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
    deploy: "cloudflare",
  },
  "server-only-hono": {
    label: "Backend only — Hono + oRPC API (apps/server-hono)",
    keep: ["apps/server-hono"],
    // No client in this pattern: both mobile variants go, and the prompt is skipped.
    mobileApp: null,
    // `i18n` survives here — a headless service still renders localized copy for
    // transactional email and push notifications via its non-React `core` export.
    unusedPackages: ["packages/tokens"],
    remove: [
      "apps/web-elysia",
      "apps/server-elysia",
      "apps/web-hono",
      "apps/fullstack-fn-only",
      "apps/fullstack-fn-and-convex",
      "packages/web-ui",
    ],
    scriptsRemove: [
      ...DEAD_SCRIPTS,
      "dev:web-elysia",
      "dev:server-elysia",
      "dev:web-hono",
      "dev:fullstack-fn",
      "dev:fullstack-convex",
      "dev:convex",
      "dev:convex:setup",
      "generate:convex-jwt-keys",
    ],
    catalogRemove: [
      ...ELYSIA_CATALOG,
      ...CONVEX_CATALOG,
      ...WEB_TOOLING_CATALOG,
      "@better-auth/expo",
    ],
    dbAppDir: "apps/server-hono",
    // The Worker *is* the app here, so it deploys through the standard app step —
    // there is no separate backend to append.
    ciAppDir: "apps/server-hono",
    ciNeedsBackend: false,
    ciBackendDir: null,
    ciBuildEnv: {
      DATABASE_URL: "postgresql://placeholder:placeholder@localhost:5432/placeholder",
      BETTER_AUTH_SECRET: "placeholder-secret-for-build-validation",
    },
    // Exactly what apps/server-hono/.env.schema declares, plus the Cloudflare credentials.
    ciDeployVars: ["CORS_ORIGIN"],
    ciDeploySecrets: [
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "DATABASE_URL",
      "BETTER_AUTH_SECRET",
    ],
    deploy: "cloudflare",
    postProcess: serverOnlyFixups,
  },
  "fullstack-fn-only": {
    label: "Fullstack serverFn only (apps/fullstack-fn-only)",
    keep: ["apps/fullstack-fn-only"],
    mobileApp: "apps/mobile",
    unusedPackages: UNUSED_PACKAGES,
    remove: [
      "apps/web-elysia",
      "apps/server-elysia",
      "apps/web-hono",
      "apps/server-hono",
      "apps/fullstack-fn-and-convex",
      "packages/infra-cloudflare",
    ],
    scriptsRemove: [
      ...DEAD_SCRIPTS,
      "dev:web-elysia",
      "dev:server-elysia",
      "dev:web-hono",
      "dev:server-hono",
      "dev:fullstack-convex",
      "dev:convex",
      "dev:convex:setup",
      "generate:convex-jwt-keys",
    ],
    catalogRemove: [...ELYSIA_CATALOG, ...HONO_ORPC_CATALOG, ...CONVEX_CATALOG],
    dbAppDir: "apps/fullstack-fn-only",
    ciAppDir: "apps/fullstack-fn-only",
    ciNeedsBackend: false,
    ciBackendDir: null,
    ciBuildEnv: {
      DATABASE_URL: "postgresql://placeholder:placeholder@localhost:5432/placeholder",
      BETTER_AUTH_SECRET: "placeholder-secret-for-build-validation",
      // Varlock validates every required schema item when Vite builds, so the build
      // needs all of the app's variables, not only the ones the code reads at build time.
      BETTER_AUTH_URL: "http://localhost:3002",
    },
    ciDeployVars: ["BETTER_AUTH_URL"],
    ciDeploySecrets: [
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "DATABASE_URL",
      "BETTER_AUTH_SECRET",
    ],
    deploy: "cloudflare",
  },
  "fullstack-fn-and-convex": {
    label: "Fullstack serverFn + Convex (apps/fullstack-fn-and-convex)",
    keep: ["apps/fullstack-fn-and-convex"],
    mobileApp: "apps/mobile-convex",
    unusedPackages: UNUSED_PACKAGES,
    remove: [
      "apps/web-elysia",
      "apps/server-elysia",
      "apps/web-hono",
      "apps/server-hono",
      "apps/fullstack-fn-only",
      "packages/infra-cloudflare",
    ],
    scriptsRemove: [
      ...DEAD_SCRIPTS,
      "dev:web-elysia",
      "dev:server-elysia",
      "dev:web-hono",
      "dev:server-hono",
      "dev:fullstack-fn",
    ],
    // NOTE: keep `wrangler` — every Worker app deploys through `varlock-wrangler`, which spawns it.
    catalogRemove: [...ELYSIA_CATALOG, ...HONO_ORPC_CATALOG],
    dbAppDir: "apps/fullstack-fn-and-convex",
    ciAppDir: "apps/fullstack-fn-and-convex",
    ciNeedsBackend: false,
    ciBackendDir: null,
    ciBuildEnv: {
      DATABASE_URL: "postgresql://placeholder:placeholder@localhost:5432/placeholder",
      BETTER_AUTH_SECRET: "placeholder-secret-for-build-validation",
      BETTER_AUTH_URL: "http://localhost:3004",
      JWT_PRIVATE_JWK:
        '{"kty":"RSA","n":"placeholder","e":"AQAB","kid":"placeholder","alg":"RS256","use":"sig"}',
      JWT_KID: "placeholder-kid",
      VITE_CONVEX_URL: "https://placeholder.convex.cloud",
    },
    ciDeployVars: ["VITE_CONVEX_URL", "BETTER_AUTH_URL"],
    ciDeploySecrets: [
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "DATABASE_URL",
      "BETTER_AUTH_SECRET",
      "JWT_PRIVATE_JWK",
      "JWT_KID",
    ],
    deploy: "cloudflare",
  },
  // `keep`, `label`, `dbAppDir` and `ciAppDir` below describe the Electron
  // default; `resolvePatternConfig` swaps them for the runtime `--desktop` picks.
  "desktop-local-first": {
    label: "Desktop local-first (apps/desktop-electron)",
    keep: [DESKTOP_APPS.electron.dir],
    // No web client and no server, so there is nothing for Expo to talk to.
    mobileApp: null,
    // The desktop app is the consumer of both: `tokens` for its stylesheet,
    // `i18n` for the UI and the tray menu. Nothing is a weed here.
    unusedPackages: [],
    remove: [
      "apps/web-elysia",
      "apps/server-elysia",
      "apps/web-hono",
      "apps/server-hono",
      "apps/fullstack-fn-only",
      "apps/fullstack-fn-and-convex",
      // A local-first app has no server, no database and no hosting, so every
      // infra-* adapter goes with them. `packages/config` only ever fed those
      // packages and the web apps their shared tsconfig; neither desktop app
      // extends it (Electron uses @electron-toolkit/tsconfig, Tauri a
      // self-contained tsconfig), so it goes too.
      "packages/web-ui",
      "packages/infra-auth",
      "packages/infra-cloudflare",
      "packages/infra-db",
      "packages/config",
    ],
    scriptsRemove: [
      ...DEAD_SCRIPTS,
      "dev:web-elysia",
      "dev:server-elysia",
      "dev:web-hono",
      "dev:server-hono",
      "dev:fullstack-fn",
      "dev:fullstack-convex",
      "dev:convex",
      "dev:convex:setup",
      "generate:convex-jwt-keys",
      "test:web",
      "test:integration",
      "test:integration:ci",
      // No infra-db, so nothing to push, migrate or inspect.
      "db:push",
      "db:studio",
      "db:generate",
      "db:migrate",
    ],
    catalogRemove: [
      ...ELYSIA_CATALOG,
      ...HONO_ORPC_CATALOG,
      ...CONVEX_CATALOG,
      // Both desktop apps bring their own React toolchain in their package.json, and their
      // renderers use CSS Modules, so the StyleX PostCSS plugin goes with web-ui.
      "@stylexjs/postcss-plugin",
      "wrangler",
      "@better-auth/expo",
      "better-auth",
      // Varlock reads the Cloudflare apps' schemas; the desktop apps have none.
      "varlock",
      "@varlock/cloudflare-integration",
    ],
    // Nothing reads a database URL, but the field is required; it is unused
    // because every db:* script is removed above.
    dbAppDir: "apps/desktop-electron",
    ciAppDir: DESKTOP_APPS.electron.dir,
    ciNeedsBackend: false,
    ciBackendDir: null,
    ciBuildEnv: {},
    ciDeployVars: [],
    ciDeploySecrets: [],
    deploy: "desktop-release",
  },
};

/**
 * The pattern's config for the chosen desktop runtime. Only `desktop-local-first`
 * depends on it: that pattern *is* the desktop app, so the app it keeps and the
 * directory CI builds follow the runtime.
 */
function resolvePatternConfig(pattern: Pattern, desktop: DesktopRuntime | null): PatternConfig {
  const config = PATTERNS[pattern];
  if (pattern !== "desktop-local-first") return config;
  const app = DESKTOP_APPS[desktop ?? "electron"];
  return {
    ...config,
    label: `Desktop local-first (${app.dir})`,
    keep: [app.dir],
    dbAppDir: app.dir,
    ciAppDir: app.dir,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function abs(rel: string): string {
  return path.join(ROOT, rel);
}

function removeDir(rel: string): boolean {
  const full = abs(rel);
  if (existsSync(full)) {
    rmSync(full, { recursive: true, force: true });
    return true;
  }
  return false;
}

function removeFile(rel: string): boolean {
  const full = abs(rel);
  if (existsSync(full)) {
    rmSync(full, { force: true });
    return true;
  }
  return false;
}

async function readJson(rel: string) {
  return Bun.file(abs(rel)).json();
}

/**
 * Delete the lines from `# >>> <marker>` through `# <<< <marker>` (inclusive).
 * Returns whether a block was found.
 */
async function removeMarkedBlock(rel: string, marker: string): Promise<boolean> {
  const full = abs(rel);
  if (!existsSync(full)) return false;
  const lines = (await Bun.file(full).text()).split("\n");
  const start = lines.findIndex((l) => l.trim().startsWith(`# >>> ${marker}`));
  const end = lines.findIndex((l) => l.trim().startsWith(`# <<< ${marker}`));
  if (start === -1 || end < start) return false;
  lines.splice(start, end - start + 1);
  await Bun.write(full, lines.join("\n"));
  return true;
}

/** Names an app's package.json pulls from the workspace catalog (`"catalog:"`). */
async function catalogRefs(appDir: string): Promise<Set<string>> {
  const pkg = await readJson(`${appDir}/package.json`);
  const deps: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies };
  return new Set(
    Object.entries(deps)
      .filter(([, version]) => version.startsWith("catalog:"))
      .map(([name]) => name),
  );
}

async function writeJson(rel: string, data: unknown): Promise<void> {
  await Bun.write(abs(rel), JSON.stringify(data, null, 2) + "\n");
}

async function writeText(rel: string, content: string): Promise<void> {
  await Bun.write(abs(rel), content);
}

/** Replace the multi-pattern template README with a minimal one for the chosen pattern. */
async function writeReadme(config: PatternConfig, toKeep: string[], name: string): Promise<void> {
  // `toKeep` is the plan main() already computed, so this can never drift from
  // what was actually kept.
  const apps = toKeep.map((p) => `- \`${p}\``).join("\n");
  const packages = [...survivingDirs("packages")].sort().join(", ");
  const hasDatabase = existsSync(abs("packages/infra-db"));

  await writeText(
    "README.md",
    `# ${name}

A ${config.label} monorepo, scaffolded from monorepo-template — DDD + Hexagonal
Architecture, TypeScript, Bun, and Turborepo.

## Getting Started

\`\`\`bash
bun install
# fill in each app's .env (or .env.local) next to its .env.schema, or run \`bun run env:pull\`${hasDatabase ? "\nbun run db:push" : ""}
bun run dev
\`\`\`

## Apps

${apps}

Shared packages live in \`packages/\`: ${packages}.

## Scripts

- \`bun run dev\` — start the app(s) in development
- \`bun run build\` — build for production
- \`bun run check-types\` — typecheck · \`bun run test\` — tests
- \`bun run lint\` / \`bun run format\` — lint / format${
      hasDatabase
        ? "\n- `bun run db:push` / `db:studio` / `db:generate` / `db:migrate` — database"
        : ""
    }

## Architecture

DDD + Hexagonal, layer-first packages. The dependency rule is strict:
\`domain <- application <- infra-*\`, and only apps wire them together. See
\`CLAUDE.md\` and \`.claude/architecture.md\`.
`,
  );
}

// One-liner purpose for each shared package, used to regenerate the architecture
// doc. Only packages that survive customization are listed.
const PACKAGE_PURPOSE: Record<string, string> = {
  domain: "Pure: Zod schemas, types, constants, repository interfaces (leaf, no deps)",
  application: "Use cases (depend only on domain interfaces)",
  "infra-db": "Drizzle schemas, repositories, mappers, Neon client",
  "infra-auth": "Better Auth base config",
  "infra-cloudflare": "Service Binding fetch + proxy handler (client-server patterns)",
  "convex-api": "Convex functions for the web app (Convex pattern)",
  "convex-auth-api": "Convex functions + Better-Auth-in-Convex (mobile-convex)",
  "web-ui": "Shared React UI (shadcn-cssinjs on StyleX) — exports built dist/",
  i18n: "Message catalogs + React provider; the non-React core export serves email, push and the Electron main process, and the Tauri core embeds the JSON catalogs for its tray",
  tokens:
    "Design tokens: one TS source generating the prefixed (web) and unprefixed (desktop) stylesheets",
  config: "Shared tsconfig",
};

const PACKAGE_ORDER = [
  "domain",
  "application",
  "infra-db",
  "infra-auth",
  "infra-cloudflare",
  "convex-api",
  "convex-auth-api",
  "web-ui",
  "i18n",
  "tokens",
  "config",
];

/** Names of the directories under a workspace folder that survived customization. */
function survivingDirs(rel: string): Set<string> {
  try {
    return new Set(
      readdirSync(abs(rel), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name),
    );
  } catch {
    return new Set<string>();
  }
}

/**
 * Regenerate the AI-context docs so they describe THIS project, not the
 * multi-pattern template. Left stale, `.claude/architecture.md` and CLAUDE.md
 * point agents at apps and packages that no longer exist ("your next agent
 * reads lies"). Runs after the rename, so it writes the final scope directly.
 */
async function regenerateAiContext(
  config: PatternConfig,
  toKeep: string[],
  scope: string,
): Promise<void> {
  const keptPackages = survivingDirs("packages");
  const packageList = PACKAGE_ORDER.filter((p) => keptPackages.has(p))
    .map((p) => `- \`${p}/\` — ${PACKAGE_PURPOSE[p]}`)
    .join("\n");
  const appList = toKeep.map((a) => `- \`${a}\``).join("\n");

  await writeText(
    ".claude/architecture.md",
    `# Architecture Context

A **${config.label}** project (DDD + Hexagonal Architecture), scaffolded from monorepo-template.

> The general architecture knowledge (DDD + hexagonal, bounded contexts, repository pattern, Result
> types, dependency injection, schema-driven validation) lives in the
> [general-knowledge hub](https://github.com/csdev19/general-knowledge) — start at
> [architecture/](https://github.com/csdev19/general-knowledge/blob/main/architecture/README.md).
> This file only maps what is specific to _this project_.

## Shared packages (layer-first)

${packageList}

**Dependency rule (strict):** \`domain <- application <- infra-*\`; only apps wire them together.
\`domain\` is a leaf, so importing it can never transitively pull in server code. Mobile apps import
only \`${scope}/domain\`.

## Apps

${appList}

See the [monorepo structure](https://github.com/csdev19/general-knowledge/blob/main/monorepos/monorepo-structure.md)
doc in the hub for the workspace / Turbo / catalog layout.
`,
  );
  console.log("  Regenerated .claude/architecture.md");

  // CLAUDE.md keeps a lot of still-valid, pattern-agnostic content, so replace
  // only the two stale bits rather than rewriting it.
  const claudePath = "CLAUDE.md";
  if (existsSync(abs(claudePath))) {
    let claude = await Bun.file(abs(claudePath)).text();

    const oldIntro = `This is a **multi-pattern** monorepo template (DDD + Hexagonal Architecture, TypeScript, Bun,
Turborepo). It ships four interchangeable web patterns plus a backend-only service pattern, mobile
and docs; \`bun run customize\` strips it down to the one you pick.`;
    const newIntro = `This is a **${config.label}** project (DDD + Hexagonal Architecture, TypeScript, Bun,
Turborepo), scaffolded from monorepo-template.`;
    if (claude.includes(oldIntro)) {
      claude = claude.replace(oldIntro, newIntro);
    } else {
      console.log("  WARNING: CLAUDE.md intro did not match — update it by hand");
    }

    // Drop the "Template Customization" section: its customize/rename commands
    // self-delete during this run, so the instructions no longer apply.
    claude = claude.replace(
      /## Template Customization[\s\S]*?(?=\n## Knowledge lives in the hub)/,
      "",
    );

    await writeText(claudePath, claude);
    console.log("  Updated CLAUDE.md");
  }
}

function choose(question: string, options: string[]): number {
  console.log(`\n${question}\n`);
  for (let i = 0; i < options.length; i++) {
    console.log(`  ${i + 1}) ${options[i]}`);
  }
  console.log();

  while (true) {
    const answer = prompt(`  Choice (1-${options.length}):`);
    if (!answer) continue;
    const idx = parseInt(answer.trim()) - 1;
    if (idx >= 0 && idx < options.length) return idx;
    console.log(`  Please enter 1-${options.length}`);
  }
}

function yesNo(question: string): boolean {
  while (true) {
    const answer = prompt(`${question} (y/n):`);
    if (!answer) continue;
    const lower = answer.trim().toLowerCase();
    if (lower === "y" || lower === "yes") return true;
    if (lower === "n" || lower === "no") return false;
    console.log("  Please enter y or n");
  }
}

async function run(cmd: string[], opts?: { silent?: boolean }): Promise<number> {
  const proc = Bun.spawn(cmd, {
    cwd: ROOT,
    stdout: opts?.silent ? "ignore" : "inherit",
    stderr: opts?.silent ? "ignore" : "inherit",
  });
  return proc.exited;
}

// ---------------------------------------------------------------------------
// Pattern fixups
// ---------------------------------------------------------------------------

/**
 * Backend-only fixups for `apps/server-hono`.
 *
 * The template's API Worker assumes a web app in front of it: the Expo Better Auth
 * plugin exists for the mobile client, and CORS is hardcoded to `exp://` because web
 * traffic arrived same-origin through the web Worker's Service Binding proxy. With no
 * client in the monorepo, both assumptions are wrong — and `@better-auth/expo` breaks
 * `bun install` outright, since this pattern drops it from the catalog.
 *
 * Every consumer now calls the service cross-origin, so the allowlist has to come from
 * `CORS_ORIGIN` and feed Better Auth's `trustedOrigins` as well.
 */
async function serverOnlyFixups(): Promise<void> {
  // 1. Drop the Expo plugin dependency (its catalog entry is gone).
  const pkgPath = "apps/server-hono/package.json";
  const serverPkg = await readJson(pkgPath);
  if (serverPkg.dependencies?.["@better-auth/expo"]) {
    delete serverPkg.dependencies["@better-auth/expo"];
    await writeJson(pkgPath, serverPkg);
    console.log("  Removed @better-auth/expo from apps/server-hono");
  }

  // 2. Rewrite the auth instance: no Expo plugin, origins from config.
  await writeText(
    "apps/server-hono/src/lib/auth.ts",
    `import { baseConfig, getCustomSession } from "@monorepo-template/infra-auth";
import { betterAuth } from "better-auth";
import { customSession } from "better-auth/plugins";
import { env } from "../env";

export const auth = betterAuth({
  ...baseConfig,
  // Every consumer of this service calls it cross-origin, so the allowlist is
  // configuration (CORS_ORIGIN) rather than a hardcoded literal.
  trustedOrigins: [...env.CORS_ORIGIN],
  plugins: [...(baseConfig.plugins ?? []), customSession(getCustomSession, baseConfig)],
});
`,
  );
  console.log("  Rewrote apps/server-hono/src/lib/auth.ts");

  // 3. Point CORS at the same allowlist.
  const entryPath = "apps/server-hono/src/index.ts";
  const entry = await Bun.file(abs(entryPath)).text();
  const oldCors = `import { auth } from "./lib/auth";
import { appRouter } from "./router";

const app = new Hono();

// CORS only needed for mobile apps — web requests come through
// the web Worker proxy via Service Bindings (same-origin, no CORS needed)
app.use(
  "*",
  cors({
    origin: ["exp://", "mobile://", "exp://*"],`;
  const newCors = `import { auth } from "./lib/auth";
import { env } from "./env";
import { appRouter } from "./router";

const app = new Hono();

// This service is consumed cross-origin by every other project, so CORS is the
// real access boundary. The allowlist is configuration (CORS_ORIGIN), and
// \`credentials: true\` forbids a wildcard origin.
app.use(
  "*",
  cors({
    origin: env.CORS_ORIGIN,`;

  if (entry.includes(oldCors)) {
    await writeText(entryPath, entry.replace(oldCors, newCors));
    console.log("  Rewrote CORS in apps/server-hono/src/index.ts");
  } else {
    console.log(
      `  WARNING: CORS block in ${entryPath} did not match — set origin: env.CORS_ORIGIN by hand`,
    );
  }
}

/**
 * Remove the Expo Better Auth plugin from a kept server app.
 *
 * The client-server server apps (`server-hono`, `server-elysia`) wire
 * `@better-auth/expo` for the mobile client. When mobile is dropped, that
 * plugin's catalog entry is removed too — so the dependency and its wiring have
 * to go, or `bun install` fails to resolve `@better-auth/expo@catalog:` and the
 * build never starts. (The backend-only pattern handles this in
 * `serverOnlyFixups`; this covers dropping mobile from a client-server pattern.)
 */
async function stripExpoFromServerApp(appDir: string): Promise<void> {
  const pkgPath = `${appDir}/package.json`;
  const pkg = await readJson(pkgPath);
  if (pkg.dependencies?.["@better-auth/expo"]) {
    delete pkg.dependencies["@better-auth/expo"];
    await writeJson(pkgPath, pkg);
    console.log(`  Removed @better-auth/expo from ${appDir}`);
  }

  const authPath = `${appDir}/src/lib/auth.ts`;
  if (!existsSync(abs(authPath))) return;

  const before = await Bun.file(abs(authPath)).text();
  const after = before
    .replace('import { expo } from "@better-auth/expo";\n', "")
    .replace(
      ", customSession(getCustomSession, baseConfig), expo()]",
      ", customSession(getCustomSession, baseConfig)]",
    )
    // These origins only matter for the Expo client; drop them with the plugin.
    .replace('[...env.CORS_ORIGIN, "exp://", "mobile://", "exp://*"]', "[...env.CORS_ORIGIN]");

  await writeText(authPath, after);
  if (after.includes("@better-auth/expo")) {
    console.log(`  WARNING: ${authPath} still references @better-auth/expo — remove it by hand`);
  } else {
    console.log(`  Dropped Expo plugin wiring from ${authPath}`);
  }
}

// ---------------------------------------------------------------------------
// CI/CD Template Generators
// ---------------------------------------------------------------------------

function generatePrValidation(config: PatternConfig, scope: string): string {
  // A pattern with no build env (the desktop app needs none) must not emit a
  // dangling `env:` key — GitHub rejects the empty mapping.
  const envLines = Object.entries(config.ciBuildEnv)
    .map(([k, v]) => `          ${k}: ${v}`)
    .join("\n");

  let backendStep = "";
  if (config.ciNeedsBackend && config.ciBackendDir) {
    backendStep = `
      - name: Build backend
        working-directory: ${config.ciBackendDir}
        run: bun run build
`;
  }

  return `name: PR Validation

# Tier: on demand only (the template's ADR 0003; hub: monorepos/release-gated-verification.md).
# Not triggered by pull requests: with a single owner and no branch protection a PR check is
# advisory — it bills every push and verifies nothing the Lefthook pre-push
# (\`bun run verify\`) has not already verified for free. Dispatch it from the Actions tab
# after a risky change (lockfile, workflows, scripts/, build config).
#
# Reopen (back to pull_request) when a second person merges to main, or branch protection
# makes the check required — then it is a guarantee instead of a notification.

on:
  workflow_dispatch:

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  validate:
    name: Validate PR
    runs-on: ubuntu-latest
    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Setup Bun
        uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.3.4

      # Keyed on inputs, never on github.sha: cache entries are immutable, so a per-SHA
      # key mints a new entry on every push. cache-cleanup.yml deletes a PR's entries
      # when it closes.
      - name: Cache bun dependencies
        uses: actions/cache@v4
        with:
          path: ~/.bun/install/cache
          key: \${{ runner.os }}-bun-\${{ hashFiles('bun.lock') }}
          restore-keys: |
            \${{ runner.os }}-bun-

      - name: Cache turbo outputs
        uses: actions/cache@v4
        with:
          path: .turbo
          key: \${{ runner.os }}-turbo-\${{ hashFiles('bun.lock', 'turbo.json') }}
          restore-keys: |
            \${{ runner.os }}-turbo-

      - name: Install dependencies
        run: bun install --frozen-lockfile

      - name: Lint
        run: bun run lint

      - name: Check formatting
        run: bunx oxfmt --check .

      - name: Build packages
        run: bun run build --filter='${scope}/*'

      - name: Type check
        run: bun run check-types

      - name: Test
        run: bun run test

      - name: Build app
        working-directory: ${config.ciAppDir}
${envLines ? `        env:\n${envLines}\n` : ""}        run: bun run build
${backendStep}`;
}

function generateDeployProduction(config: PatternConfig, scope: string): string {
  // `bun run deploy` is `varlock-wrangler deploy`: it resolves the app's schema from
  // the process env and uploads the __VARLOCK_ENV secret. wrangler-action's `secrets:`
  // list would skip that, leaving the Worker without its resolved env. So each step
  // receives exactly the variables the app's schema declares (public ones from
  // `vars.*`, the rest from `secrets.*`), and the build step gets them too because
  // Varlock validates required items at build time.
  const CLOUDFLARE_KEYS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"];
  const envBlock = (keys: string[], publicKeys: string[]) =>
    keys
      .map((k) => `          ${k}: \${{ ${publicKeys.includes(k) ? "vars" : "secrets"}.${k} }}`)
      .join("\n");

  const appKeys = [...config.ciDeployVars, ...config.ciDeploySecrets].filter(
    (k) => !CLOUDFLARE_KEYS.includes(k),
  );
  const appEnvLines = envBlock(appKeys, config.ciDeployVars);
  const deployEnvLines = envBlock([...CLOUDFLARE_KEYS, ...appKeys], config.ciDeployVars);

  let backendStep = "";
  if (config.ciNeedsBackend && config.ciBackendDir) {
    // The server's schema declares these three; the web app's schema declares none of them.
    const backendEnvLines = envBlock(
      [...CLOUDFLARE_KEYS, "DATABASE_URL", "CORS_ORIGIN", "BETTER_AUTH_SECRET"],
      ["CORS_ORIGIN"],
    );
    backendStep = `
      - name: Deploy Backend to Cloudflare Workers
        working-directory: ${config.ciBackendDir}
        env:
${backendEnvLines}
        run: bun run deploy
`;
  }

  return `name: Deploy to Production

on:
  push:
    branches:
      - production

jobs:
  deploy-production:
    name: Deploy to production
    runs-on: ubuntu-latest
    environment: production

    steps:
      - name: Checkout code
        uses: actions/checkout@v4

      - name: Setup Bun
        uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.3.4

      - name: Install dependencies
        run: bun install --frozen-lockfile

      - name: Build packages only
        run: bun run build --filter='${scope}/*'

      - name: Build app
        working-directory: ${config.ciAppDir}
${appEnvLines ? `        env:\n${appEnvLines}\n` : ""}        run: bun run build

      - name: Deploy to Cloudflare Workers
        working-directory: ${config.ciAppDir}
        env:
${deployEnvLines}
        run: bun run deploy
${backendStep}`;
}

// ---------------------------------------------------------------------------
// CLI args (non-interactive mode)
// ---------------------------------------------------------------------------

const PATTERN_KEYS: Pattern[] = [
  "client-server-elysia",
  "client-server-hono",
  "server-only-hono",
  "fullstack-fn-only",
  "fullstack-fn-and-convex",
  "desktop-local-first",
];

// Friendly aliases accepted by --pattern in addition to the canonical keys.
const PATTERN_ALIASES: Record<string, Pattern> = {
  "client-server-elysia": "client-server-elysia",
  elysia: "client-server-elysia",
  "client-server-hono": "client-server-hono",
  hono: "client-server-hono",
  "server-only-hono": "server-only-hono",
  "server-only": "server-only-hono",
  backend: "server-only-hono",
  "fullstack-fn-only": "fullstack-fn-only",
  fn: "fullstack-fn-only",
  "fullstack-fn-and-convex": "fullstack-fn-and-convex",
  convex: "fullstack-fn-and-convex",
  "desktop-local-first": "desktop-local-first",
  desktop: "desktop-local-first",
};

interface Choices {
  pattern: Pattern;
  keepMobile: boolean;
  keepDocs: boolean;
  keepConvex: boolean;
  /** The desktop runtime to keep, or `null` to drop both desktop apps. */
  desktop: DesktopRuntime | null;
  projectName: string | null;
}

interface CliArgs {
  pattern?: string;
  mobile?: boolean;
  docs?: boolean;
  convex?: boolean;
  /** A runtime from `--desktop[=<runtime>]`, `null` from `--no-desktop`. */
  desktop?: DesktopRuntime | null;
  name?: string;
  yes: boolean;
  dryRun: boolean;
  skipVerify: boolean;
  help: boolean;
}

const HELP = `Monorepo Template Customizer

Interactive:
  bun run customize

Non-interactive (for CI / agents):
  bun run customize --pattern <p> [options]

Patterns (--pattern):
  client-server-elysia    | elysia
  client-server-hono      | hono
  server-only-hono        | server-only | backend
  fullstack-fn-only       | fn
  fullstack-fn-and-convex | convex
  desktop-local-first     | desktop

Options:
  --name <kebab>         Project scope (@name). Omit to skip the rename.
  --mobile / --no-mobile Keep/drop the Expo app (default: drop)
  --docs   / --no-docs   Keep/drop the docs site (default: drop)
  --convex / --no-convex Keep/drop Convex skills (default: drop; forced on for the convex pattern)
  --desktop[=electron|tauri] / --no-desktop
                         Keep one desktop app, or none (default: none; a bare
                         --desktop means electron). The desktop pattern always
                         keeps one, electron unless you pass --desktop=tauri.
                         Keeping either also keeps the i18n and tokens packages,
                         which both consume.
  --dry-run              Print the plan and exit without touching anything
  --skip-verify          Do the transforms but skip install + build + typecheck
  --yes, -y              Skip the confirmation prompt (interactive mode)
  -h, --help             Show this help

Exit codes: 0 ok - 1 build/typecheck failed - 2 bad arguments`;

/** Print a usage error to stderr and exit with the "bad arguments" code. */
function fail(msg: string): never {
  console.error(`Error: ${msg}`);
  console.error("Run 'bun run customize --help' for usage.");
  process.exit(2);
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { yes: false, dryRun: false, skipVerify: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") out.help = true;
    else if (a === "-y" || a === "--yes") out.yes = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--skip-verify") out.skipVerify = true;
    else if (a === "--mobile") out.mobile = true;
    else if (a === "--no-mobile") out.mobile = false;
    else if (a === "--docs") out.docs = true;
    else if (a === "--no-docs") out.docs = false;
    else if (a === "--convex") out.convex = true;
    else if (a === "--no-convex") out.convex = false;
    else if (a === "--desktop") out.desktop = "electron";
    else if (a.startsWith("--desktop=")) {
      const runtime = a.slice("--desktop=".length).trim().toLowerCase();
      if (!isDesktopRuntime(runtime)) {
        fail(`Unknown desktop runtime: "${runtime}". One of: ${DESKTOP_RUNTIMES.join(", ")}`);
      }
      out.desktop = runtime;
    } else if (a === "--no-desktop") out.desktop = null;
    else if (a === "--pattern") out.pattern = argv[++i];
    else if (a.startsWith("--pattern=")) out.pattern = a.slice("--pattern=".length);
    else if (a === "--name") out.name = argv[++i];
    else if (a.startsWith("--name=")) out.name = a.slice("--name=".length);
    else fail(`Unknown argument: ${a}`);
  }
  return out;
}

function resolvePattern(input: string): Pattern {
  const key = PATTERN_ALIASES[input.trim().toLowerCase()];
  if (!key) fail(`Unknown pattern: "${input}". One of: ${PATTERN_KEYS.join(", ")}`);
  return key;
}

/** Build the choice set from CLI flags (non-interactive mode). */
function choicesFromArgs(args: CliArgs): Choices {
  if (!args.pattern) fail("--pattern is required in non-interactive mode.");
  const pattern = resolvePattern(args.pattern);
  const config = PATTERNS[pattern];

  // Backend-only patterns have no mobile app, so --mobile is meaningless there.
  if (args.mobile && config.mobileApp === null) {
    console.error("Warning: --mobile ignored (this pattern has no mobile app).");
  }
  const keepMobile = config.mobileApp === null ? false : (args.mobile ?? false);
  const keepDocs = args.docs ?? false;
  // The Convex fullstack pattern always keeps Convex; everything else defaults off.
  const keepConvex = pattern === "fullstack-fn-and-convex" ? true : (args.convex ?? false);
  // The desktop pattern IS the desktop app; --no-desktop would leave nothing.
  if (args.desktop === null && pattern === "desktop-local-first") {
    console.error("Warning: --no-desktop ignored (this pattern is the desktop app).");
  }
  const desktop =
    pattern === "desktop-local-first" ? (args.desktop ?? "electron") : (args.desktop ?? null);
  const projectName = args.name?.replace(/^@/, "").trim() || null;

  return { pattern, keepMobile, keepDocs, keepConvex, desktop, projectName };
}

/** Gather the choice set interactively via prompts (TTY mode). */
function choicesInteractive(): Choices {
  const patternIdx = choose("Which architecture pattern?", [
    "Client-Server Elysia -- Frontend (apps/web-elysia) + Elysia API (apps/server-elysia)",
    "Client-Server Hono + oRPC -- Frontend (apps/web-hono) + Hono API (apps/server-hono)",
    "Backend only -- Hono + oRPC API (apps/server-hono), no client",
    "Fullstack serverFn only -- Single app using TanStack Start server functions",
    "Fullstack serverFn + Convex -- TanStack Start with Convex real-time backend",
    "Desktop local-first -- Electron or Tauri app, no server, no web client",
  ]);
  const pattern = PATTERN_KEYS[patternIdx];
  const config = PATTERNS[pattern];

  // Backend-only patterns have no mobile counterpart, so there is nothing to ask.
  const keepMobile =
    config.mobileApp === null ? false : yesNo("\nKeep mobile app (Expo + React Native)?");
  const keepDocs = yesNo("Keep documentation site (Astro Starlight)?");
  const keepConvex =
    pattern === "fullstack-fn-and-convex"
      ? true
      : yesNo("Keep Convex skills (for future integration)?");
  // The desktop pattern always keeps one app, so it only asks which runtime.
  const runtimeLabels = DESKTOP_RUNTIMES.map((r) => DESKTOP_APPS[r].label);
  const desktop: DesktopRuntime | null =
    pattern === "desktop-local-first"
      ? DESKTOP_RUNTIMES[choose("Which desktop runtime?", runtimeLabels)]
      : ([null, ...DESKTOP_RUNTIMES] as const)[
          choose("Keep a desktop app (local-first)?", ["No", ...runtimeLabels])
        ];

  console.log('\nProject name (kebab-case, e.g. "my-app").');
  console.log("This replaces @monorepo-template scope everywhere.");
  const rawName = prompt("  Name (or press Enter to skip):") || null;
  const projectName = rawName?.replace(/^@/, "").trim() || null;

  return { pattern, keepMobile, keepDocs, keepConvex, desktop, projectName };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    process.exit(0);
  }

  // Non-interactive whenever a pattern is passed; otherwise fall back to prompts.
  const interactive = !args.pattern;

  console.log("\n=== Monorepo Template Customizer ===\n");
  console.log("This will strip the template to your chosen architecture pattern,");
  console.log("remove features you don't need, and rename the project scope.");

  // --- Gather choices ---

  const { pattern, keepMobile, keepDocs, keepConvex, desktop, projectName } = interactive
    ? choicesInteractive()
    : choicesFromArgs(args);
  const config = resolvePatternConfig(pattern, desktop);
  const keepDesktop = desktop !== null;
  const keptDesktopApp = desktop ? DESKTOP_APPS[desktop] : null;
  const droppedDesktopApps = DESKTOP_RUNTIMES.filter((r) => r !== desktop).map(
    (r) => DESKTOP_APPS[r],
  );

  const scope = projectName ? `@${projectName}` : "@monorepo-template";

  // --- Confirm ---

  const toDelete = [...config.remove, ...survivingUnusedPackages(config, keepDesktop)];
  for (const app of droppedDesktopApps) toDelete.push(app.dir);
  // Mobile: keep only this pattern's variant (if the user wants mobile); the other
  // mobile variant is always removed.
  const keepMobileConvex = keepMobile && config.mobileApp === "apps/mobile-convex";
  for (const m of MOBILE_APPS) {
    if (m !== config.mobileApp || !keepMobile) toDelete.push(m);
  }
  // `convex-auth-api` is only consumed by `mobile-convex`.
  if (!keepMobileConvex) toDelete.push("packages/convex-auth-api");
  if (!keepDocs) toDelete.push("apps/documentation");
  if (!keepConvex) toDelete.push("packages/convex-api");

  const toKeep = [
    ...config.keep,
    ...(keepMobile && config.mobileApp ? [config.mobileApp] : []),
    ...(keepDocs ? ["apps/documentation"] : []),
    // The desktop pattern already lists it in `keep`; don't list it twice.
    ...(keptDesktopApp && !config.keep.includes(keptDesktopApp.dir) ? [keptDesktopApp.dir] : []),
  ];

  console.log("\n" + "=".repeat(50));
  console.log("  CUSTOMIZATION PLAN");
  console.log("=".repeat(50));
  console.log(`\n  Pattern:  ${config.label}`);
  console.log(`  Mobile:   ${keepMobile ? "keep" : "remove"}`);
  console.log(`  Docs:     ${keepDocs ? "keep" : "remove"}`);
  console.log(`  Convex:   ${keepConvex ? "keep" : "remove"}`);
  console.log(`  Desktop:  ${desktop ?? "remove"}`);
  console.log(`  Scope:    ${projectName ? `@monorepo-template -> ${scope}` : "no rename"}`);
  console.log(`\n  DELETE: ${toDelete.join(", ")}`);
  console.log(`  KEEP:   ${toKeep.join(", ")}`);

  if (args.dryRun) {
    console.log("\nDry run — no changes made.");
    process.exit(0);
  }

  // In non-interactive mode there is no TTY to confirm against, so proceed
  // directly. Interactive runs still ask, unless --yes was passed.
  if (interactive && !args.yes) {
    if (!yesNo("\nProceed?")) {
      console.log("Aborted.");
      process.exit(0);
    }
  }

  console.log("\n" + "=".repeat(50));
  console.log("  EXECUTING");
  console.log("=".repeat(50));

  // --- Step 1: Delete app directories ---

  console.log("\n[1/8] Deleting app directories...");
  for (const dir of toDelete) {
    if (removeDir(dir)) console.log(`  Deleted ${dir}/`);
  }

  // --- Step 2: Remove Convex-only files ---

  if (!keepConvex) {
    console.log("\n[2/8] Removing Convex-only files...");
    // The Convex JWT key generator is only meaningful for fullstack-fn-and-convex.
    // Its package.json script is stripped elsewhere; delete the orphaned file too.
    if (removeFile("scripts/generate-convex-jwt-keys.ts")) {
      console.log("  Removed scripts/generate-convex-jwt-keys.ts");
    }
  } else {
    console.log("\n[2/8] Keeping Convex files.");
  }

  // --- Step 3: Update root package.json ---

  console.log("\n[3/8] Updating root package.json...");
  const pkg = await readJson("package.json");

  // Remove scripts for deleted apps
  const scriptsToRemove = [...config.scriptsRemove];
  if (!keepMobile) scriptsToRemove.push("dev:native");
  // `test:web` filters the web-ui package; drop it when that package is gone
  // (backend-only), or `turbo` errors on a filter that matches nothing.
  if (toDelete.includes("packages/web-ui")) scriptsToRemove.push("test:web");
  // The integration suite targets the Hono API app; drop its scripts when that
  // app is not part of the chosen pattern.
  if (toDelete.includes("apps/server-hono")) {
    scriptsToRemove.push("test:integration", "test:integration:ci");
  }
  // Each desktop app's scripts filter that app; turbo errors on a filter matching nothing.
  for (const app of droppedDesktopApps) scriptsToRemove.push(...app.scripts);
  for (const script of scriptsToRemove) {
    if (pkg.scripts?.[script]) {
      delete pkg.scripts[script];
      console.log(`  Removed script: ${script}`);
    }
  }

  // Repoint dev:native at this pattern's mobile app (e.g. mobile-convex).
  if (keepMobile && config.mobileApp && pkg.scripts?.["dev:native"]) {
    const mobileName = config.mobileApp.split("/")[1];
    pkg.scripts["dev:native"] = `turbo run dev -F ${mobileName}`;
    console.log(`  Repointed dev:native -> ${mobileName}`);
  }

  // Point db:* at the kept app, whose Varlock schema (and dotenv files) define DATABASE_URL
  for (const key of ["db:push", "db:studio", "db:generate", "db:migrate"]) {
    if (pkg.scripts?.[key]) {
      pkg.scripts[key] = pkg.scripts[key].replace(
        /--path apps\/[^/\s]+\//,
        `--path ${config.dbAppDir}/`,
      );
    }
  }
  console.log(`  Updated db:* scripts -> ${config.dbAppDir}`);

  // Remove catalog entries
  const catalogToRemove = [...config.catalogRemove];
  if (!keepMobile) catalogToRemove.push("@better-auth/expo");
  // A kept desktop app is an add-on the pattern's list knows nothing about (e.g.
  // backend-only drops `vite`), so never remove a catalog entry it still uses.
  const desktopCatalog = keptDesktopApp ? await catalogRefs(keptDesktopApp.dir) : new Set<string>();
  for (const entry of catalogToRemove.filter((e) => !desktopCatalog.has(e))) {
    if (pkg.workspaces?.catalog?.[entry]) {
      delete pkg.workspaces.catalog[entry];
      console.log(`  Removed catalog: ${entry}`);
    }
    // The root also installs varlock (for the db:* scripts) from the catalog.
    if (pkg.devDependencies?.[entry] === "catalog:") delete pkg.devDependencies[entry];
  }

  // Remove the customize/rename scripts (they'll be cleaned up later)
  delete pkg.scripts?.["customize"];
  delete pkg.scripts?.["rename"];

  await writeJson("package.json", pkg);

  // --- Step 4: Pattern-specific source fixups ---

  if (config.postProcess) {
    console.log("\n[4/8] Applying pattern-specific fixups...");
    await config.postProcess();
  }

  // --- Step 4b: Drop Expo wiring when a client-server pattern loses mobile ---
  // Only client-server patterns keep a server-* app AND pair with mobile
  // (mobileApp !== null). The backend-only pattern (mobileApp === null) already
  // strips Expo in its own postProcess, so it is excluded here.
  if (!keepMobile && config.mobileApp !== null) {
    const serverApp = config.keep.find((k) => k.startsWith("apps/server"));
    if (serverApp) {
      console.log("\n[4b/8] Dropping Expo wiring (mobile removed)...");
      await stripExpoFromServerApp(serverApp);
    }
  }

  // --- Step 5: Generate CI/CD workflows ---

  console.log("\n[5/8] Generating CI/CD workflows...");
  await writeText(".github/workflows/pr-validation.yml", generatePrValidation(config, scope));
  console.log("  Generated .github/workflows/pr-validation.yml");

  if (config.deploy === "cloudflare") {
    await writeText(
      ".github/workflows/deploy-production.yml",
      generateDeployProduction(config, scope),
    );
    console.log("  Generated .github/workflows/deploy-production.yml");
  } else {
    // Nothing to deploy to a Worker: the desktop app ships from its
    // `desktop-<runtime>-v*` tag through the committed release-desktop-*.yml.
    if (removeFile(".github/workflows/deploy-production.yml")) {
      console.log("  Removed .github/workflows/deploy-production.yml (nothing to deploy)");
    }
  }

  // The desktop workflows are committed, not generated — drop them with their app.
  for (const app of droppedDesktopApps) {
    for (const workflow of app.workflows) {
      if (removeFile(workflow)) console.log(`  Removed ${workflow}`);
    }
  }

  // A dropped desktop app's pre-push job would run a script that no longer exists.
  for (const app of droppedDesktopApps) {
    if (app.hookMarker && (await removeMarkedBlock("lefthook.yml", app.hookMarker))) {
      console.log(`  Removed the ${app.hookMarker} pre-push job from lefthook.yml`);
    }
  }

  // --- Step 6: Clean lint configs ---

  console.log("\n[6/8] Cleaning up lint configs...");

  // Collect kept app directories for routeTree filtering
  const keptApps = new Set(toKeep.map((p) => p.split("/")[1]).filter(Boolean));

  for (const configFile of [".oxlintrc.json", ".oxfmtrc.json"]) {
    const full = abs(configFile);
    if (!existsSync(full)) continue;

    try {
      const data = await readJson(configFile);
      if (data.ignorePatterns) {
        data.ignorePatterns = data.ignorePatterns.filter((p: string) => {
          // Remove app-specific routeTree entries for deleted apps
          const routeTreeMatch = p.match(/^apps\/([^/]+)\/src\/routeTree\.gen\.ts$/);
          if (routeTreeMatch) {
            return keptApps.has(routeTreeMatch[1]);
          }
          // Remove Next.js patterns if no docs
          if (!keepDocs && p === "**/.next/**") return false;
          if (!keepDocs && p === "**/.source/**") return false;
          return true;
        });
        await writeJson(configFile, data);
        console.log(`  Cleaned ${configFile}`);
      }
    } catch {
      // Not valid JSON or no ignorePatterns — skip
    }
  }

  // --- Step 7: Remove customize files ---

  console.log("\n[7/8] Removing customization files...");
  removeDir(".claude/skills/customize-template");
  removeFile(".claude/commands/customize-template.md");
  // Maintaining the template means editing customize.ts, which is deleted below.
  removeDir(".claude/skills/extending-the-template");
  // The verify skill drives the Expo app; without mobile it has nothing to drive.
  if (!keepMobile) {
    removeDir(".claude/skills/verify");
    console.log("  Removed .claude/skills/verify/ (mobile dropped)");
  }
  console.log("  Removed .claude/skills/customize-template/");
  console.log("  Removed .claude/skills/extending-the-template/");
  console.log("  Removed .claude/commands/customize-template.md");

  // --- Step 8: Rename + Install + Verify ---

  if (projectName) {
    console.log(`\n[8/8] Renaming @monorepo-template -> ${scope}...`);
    await run(["bun", "run", abs("scripts/rename.ts"), projectName, "--skip-install"]);
  } else {
    console.log("\n[8/8] Skipping rename.");
  }

  // Regenerate a minimal README for the chosen pattern — the template's
  // multi-pattern README (with the "Choose your pattern" flow) no longer
  // applies once customized.
  await writeReadme(config, toKeep, projectName ?? "app");
  console.log("  Regenerated README.md");

  // Rewrite the AI-context docs so agents don't read references to deleted apps.
  await regenerateAiContext(config, toKeep, scope);

  // Clean up scripts
  removeFile("scripts/rename.ts");
  removeFile("scripts/customize.ts");
  try {
    const files = readdirSync(abs("scripts"));
    if (files.length === 0) removeDir("scripts");
  } catch {
    // directory doesn't exist
  }

  // Install + verify. `--skip-verify` stops after the structural transforms —
  // useful for fast tests and for agents that install/build on their own.
  let buildCode = 0;
  let typesCode = 0;
  if (args.skipVerify) {
    console.log("\nSkipping install + build + typecheck (--skip-verify).");
  } else {
    console.log("\nInstalling dependencies...");
    await run(["bun", "install"]);

    console.log("\nVerifying build...");
    buildCode = await run(["bun", "run", "build"]);

    console.log("\nType checking...");
    typesCode = await run(["bun", "run", "check-types"]);
  }

  // --- Summary ---

  console.log("\n" + "=".repeat(50));
  console.log("  DONE");
  console.log("=".repeat(50));
  console.log(`\n  Pattern:  ${config.label}`);
  console.log(`  Scope:    ${scope}`);
  console.log(
    `  Build:    ${args.skipVerify ? "SKIPPED" : buildCode === 0 ? "PASS" : "FAIL (check errors above)"}`,
  );
  console.log(
    `  Types:    ${args.skipVerify ? "SKIPPED" : typesCode === 0 ? "PASS" : "FAIL (check errors above)"}`,
  );

  console.log("\n  Remaining manual steps:");
  console.log("  - Commit the changes");

  console.log("\n  Run 'bun run dev' to start developing!\n");

  // Surface verification failures to the caller (CI / agents) — a broken build
  // or typecheck must not exit 0.
  process.exit(buildCode !== 0 || typesCode !== 0 ? 1 : 0);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
