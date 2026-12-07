# Hiring Tool Server

## Setup

```
bun install
```

The variables this Worker needs are declared in `.env.schema` (type, required, sensitive). Create a
`.env` (then `.env.local`) file next to it with the values; [Varlock](https://varlock.dev) reads
them, `bun run dev` runs Wrangler through `varlock-wrangler`, and `bunx varlock load` checks them.
Never create a `.dev.vars` file: Varlock refuses to run when one exists.

To deploy from a local machine, use the `deploy` script. `varlock-wrangler deploy` sends the
non-sensitive values as vars and the sensitive ones as secrets, so there is no `wrangler secret put`
step. A bare `wrangler deploy` skips that and the Worker fails on its first `ENV` read.

After editing `.env.schema`, run `bun run env:generate` and commit `src/env.generated.ts`.

## Run the server

```
bun run dev
```

## Deploy the server

```
bun run deploy
```
