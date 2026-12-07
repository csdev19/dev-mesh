// The real `cloudflare:workers` module only exists in the workerd runtime and
// would crash under Node/Vitest. `vitest.integration.config.ts` aliases the
// import to this file, so `@varlock/cloudflare-integration/init` reads `__VARLOCK_ENV`
// from `process.env` instead of a Worker binding. `varlock run -- vitest ...` puts that
// blob there (values from `process.env`, then the dotenv files, validated by `.env.schema`).
export const env = globalThis.process.env;
