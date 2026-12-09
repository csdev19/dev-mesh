import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { computeActionVersionHash } from "@dev-mesh/application";
import {
  ActionDefinitionSchema,
  isCwdAllowed,
  normalizeAbsolutePath,
  type ActionDefinition,
  type ActionParam,
} from "@dev-mesh/domain/schemas";
import { listFlag, stringFlag, type ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { formatDuration, parseDuration } from "../duration";
import { ActionsStore, PolicyStore } from "../storage/policy";
import { TRUST_OWNERS_WARNING } from "./up";
import { EXIT_FAILURE, EXIT_OK, deviceAuth, openSession, reportError, usageError } from "./common";

const USAGE = "actions sync [--force] | add <slug> ... | list | rm <slug> | policy [...]";

/** `dev-mesh actions sync|add|list|rm|policy`: this host's approved action catalog. */
export async function actionsCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [sub, ...rest] = args.positionals;
  switch (sub) {
    case "sync":
      return syncActions(args, ctx);
    case "add":
      return addAction(args, rest, ctx);
    case "list":
      return listActions(ctx);
    case "rm":
      return removeAction(rest, ctx);
    case "policy":
      return policyCommand(args, ctx);
    default:
      return usageError(ctx, `usage: dev-mesh ${USAGE}`);
  }
}

// -- add ---------------------------------------------------------------------

function parseNameValue(entry: string): [string, string] | null {
  const at = entry.indexOf("=");
  return at <= 0 ? null : [entry.slice(0, at), entry.slice(at + 1)];
}

/** A definition from `--json <file>` or from flags. Returns an error text on failure. */
function definitionFromArgs(
  args: ParsedArgs,
  slug: string,
  ctx: CliContext,
): { readonly data: ActionDefinition } | { readonly error: string } {
  const jsonPath = stringFlag(args, "json");
  let candidate: unknown;
  if (jsonPath !== undefined) {
    try {
      const parsed = JSON.parse(
        readFileSync(resolve(ctx.platform.cwd(), jsonPath), "utf8"),
      ) as Record<string, unknown>;
      candidate = { ...parsed, slug };
    } catch {
      return { error: `Cannot read a JSON definition from ${jsonPath}.` };
    }
  } else {
    const exe = stringFlag(args, "exe");
    if (exe === undefined) return { error: "Give --exe <executable> (or --json <file>)." };
    const timeoutText = stringFlag(args, "timeout") ?? "5m";
    const timeoutMs = parseDuration(timeoutText);
    if (timeoutMs === null)
      return { error: `Invalid --timeout "${timeoutText}"; use e.g. 90s or 5m.` };
    const optional = new Set(listFlag(args, "optional"));
    const defaults = new Map<string, string>();
    for (const entry of listFlag(args, "default")) {
      const pair = parseNameValue(entry);
      if (pair === null) return { error: `--default expects name=value, got "${entry}".` };
      defaults.set(pair[0], pair[1]);
    }
    const paramsSchema: ActionParam[] = [];
    for (const entry of listFlag(args, "var")) {
      const pair = parseNameValue(entry);
      if (pair === null) return { error: `--var expects name=pattern, got "${entry}".` };
      const [name, pattern] = pair;
      paramsSchema.push({
        name,
        pattern,
        required: !optional.has(name),
        ...(defaults.has(name) ? { defaultValue: defaults.get(name) as string } : {}),
      });
    }
    candidate = {
      slug,
      label: stringFlag(args, "label") ?? slug,
      ...(stringFlag(args, "description") !== undefined
        ? { description: stringFlag(args, "description") }
        : {}),
      executable: exe,
      argsTemplate: [...listFlag(args, "arg")],
      paramsSchema,
      cwd: resolve(stringFlag(args, "cwd") ?? ctx.platform.cwd()),
      timeoutMs,
    };
  }
  const parsed = ActionDefinitionSchema.safeParse(candidate);
  return parsed.success
    ? { data: parsed.data }
    : { error: `Invalid action: ${parsed.error.issues.map((issue) => issue.message).join(" ")}` };
}

async function addAction(
  args: ParsedArgs,
  rest: readonly string[],
  ctx: CliContext,
): Promise<number> {
  const [slug] = rest;
  if (slug === undefined || rest.length > 1) {
    return usageError(
      ctx,
      "usage: dev-mesh actions add <slug> --exe <path> [--arg=<token> ...] [--cwd <dir>] [--timeout <dur>] [--label <text>] [--var name=pattern ...] [--optional name] [--default name=value]\n" +
        "       dev-mesh actions add <slug> --json <file>\n" +
        "Arguments that start with `--` need the inline form: --arg=--filter. Placeholders look like {{name}}.",
    );
  }
  const built = definitionFromArgs(args, slug, ctx);
  if ("error" in built) return usageError(ctx, built.error);

  const store = new ActionsStore(ctx.home, ctx.now);
  const before = await store.bySlug(slug);
  const entry = await store.approve(built.data);
  const verb = before === null ? "Added" : "Replaced";
  ctx.io.out(`${verb} "${slug}" and approved it on this machine.`);
  ctx.io.out(`versionHash ${entry.approvedVersionHash}`);
  const { policy } = await new PolicyStore(ctx.home).load();
  if (!isCwdAllowed(built.data.cwd, policy.allowedCwdPrefixes)) {
    ctx.io.out(
      `Note: ${built.data.cwd} is not inside an allowed prefix, so runs will be rejected. Allow it with: dev-mesh actions policy --allow-cwd ${built.data.cwd}`,
    );
  }
  ctx.io.out("Publish it to the mesh with: dev-mesh actions sync");
  return EXIT_OK;
}

// -- list --------------------------------------------------------------------

function commandLine(def: ActionDefinition): string {
  return [def.executable, ...def.argsTemplate.map((arg) => JSON.stringify(arg))].join(" ");
}

async function listActions(ctx: CliContext): Promise<number> {
  const store = new ActionsStore(ctx.home, ctx.now);
  const { entries, problems } = await store.load();
  for (const problem of problems) ctx.io.err(`warning: ${problem}`);
  if (entries.length === 0) {
    ctx.io.out("No actions are approved on this machine. Add one with `dev-mesh actions add`.");
    return EXIT_OK;
  }

  const remote = new Map<string, { hash: string; status: string }>();
  const session = await openSession({ ...ctx, io: { ...ctx.io, err: () => undefined } });
  let online = false;
  if (typeof session !== "number") {
    try {
      const rows = await session.plane.listActions(await deviceAuth(session.credentials), {
        targetDeviceId: session.credentials.deviceId,
      });
      if (rows.error === null) {
        online = true;
        for (const row of rows.data) {
          remote.set(row.slug, { hash: row.versionHash, status: row.approvalStatus });
        }
      }
    } catch {
      // Offline: the local list is still the truth.
    }
  }
  for (const entry of entries) {
    const intact = await store.integrity(entry);
    const published = remote.get(entry.definition.slug);
    const state = !intact
      ? "TAMPERED (not runnable)"
      : !online
        ? "offline"
        : published === undefined
          ? "not published"
          : published.status === "pending_approval"
            ? "remote edit pending: run `dev-mesh approve`"
            : published.hash === entry.approvedVersionHash
              ? "in sync"
              : "differs from the mesh: run `dev-mesh actions sync`";
    ctx.io.out(`${entry.definition.slug}  ${entry.approvedVersionHash.slice(0, 12)}  ${state}`);
    ctx.io.out(
      `    ${commandLine(entry.definition)}   (cwd ${entry.definition.cwd}, timeout ${formatDuration(entry.definition.timeoutMs)})`,
    );
  }
  return EXIT_OK;
}

// -- rm ----------------------------------------------------------------------

async function removeAction(rest: readonly string[], ctx: CliContext): Promise<number> {
  const [slug] = rest;
  if (slug === undefined || rest.length > 1)
    return usageError(ctx, "usage: dev-mesh actions rm <slug>");
  const store = new ActionsStore(ctx.home, ctx.now);
  const entry = await store.bySlug(slug);
  if (entry === null) {
    ctx.io.err(`error: no local action "${slug}".`);
    return EXIT_FAILURE;
  }
  await store.remove(slug);
  ctx.io.out(`Removed "${slug}" from this machine; it can no longer run here.`);
  if (entry.actionId !== undefined) {
    const session = await openSession(ctx);
    if (typeof session !== "number") {
      const removed = await session.plane.removeAction(
        await deviceAuth(session.credentials),
        entry.actionId,
      );
      if (removed.error) ctx.io.err(`warning: the mesh still lists it (${removed.error.message}).`);
    }
  }
  return EXIT_OK;
}

// -- sync --------------------------------------------------------------------

async function syncActions(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;
  const auth = await deviceAuth(credentials);
  const store = new ActionsStore(ctx.home, ctx.now);
  const { entries, problems } = await store.load();
  for (const problem of problems) ctx.io.err(`warning: ${problem}`);
  if (entries.length === 0) {
    ctx.io.out("Nothing to publish: no local actions. Add one with `dev-mesh actions add`.");
    return EXIT_OK;
  }
  const remote = await plane.listActions(auth, { targetDeviceId: credentials.deviceId });
  if (remote.error) return reportError(ctx, remote.error);
  const remoteBySlug = new Map(remote.data.map((row) => [row.slug, row]));
  const force = args.flags.has("force");

  let failures = 0;
  for (const entry of entries) {
    const slug = entry.definition.slug;
    if (!(await store.integrity(entry))) {
      ctx.io.err(`skipped "${slug}": its local definition does not match what was approved.`);
      failures += 1;
      continue;
    }
    const published = remoteBySlug.get(slug);
    if (
      published !== undefined &&
      published.approvalStatus === "pending_approval" &&
      published.versionHash !== entry.approvedVersionHash &&
      !force
    ) {
      ctx.io.err(
        `skipped "${slug}": an owner proposed an edit that is waiting for you. Review it with \`dev-mesh approve\`, or overwrite it with --force.`,
      );
      continue;
    }
    const sent = await plane.upsertFromHost(auth, {
      definition: entry.definition,
      versionHash: await computeActionVersionHash(entry.definition),
    });
    if (sent.error) {
      ctx.io.err(`failed "${slug}": ${sent.error.message}`);
      failures += 1;
      continue;
    }
    await store.bindActionId(slug, sent.data.id);
    // The host just published: no signed proposal issued before now may roll this back.
    await store.recordProposalMark(credentials.deviceId, sent.data.id, ctx.now());
    ctx.io.out(`published "${slug}" (${sent.data.versionHash.slice(0, 12)})`);
  }
  return failures === 0 ? EXIT_OK : EXIT_FAILURE;
}

// -- policy ------------------------------------------------------------------

async function policyCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const store = new PolicyStore(ctx.home);
  const loaded = await store.load();
  if (loaded.problem !== undefined) {
    ctx.io.err(`error: ${loaded.problem}`);
    return EXIT_FAILURE;
  }
  let policy = loaded.policy;
  let changed = false;

  const trust = stringFlag(args, "trust-owners");
  if (trust !== undefined) {
    if (trust !== "on" && trust !== "off") return usageError(ctx, "--trust-owners takes on or off");
    policy = { ...policy, trustOwners: trust === "on" };
    changed = true;
  }
  const max = stringFlag(args, "max-runs");
  if (max !== undefined) {
    const value = Number(max);
    if (!Number.isInteger(value) || value < 1 || value > 16) {
      return usageError(ctx, "--max-runs takes a whole number from 1 to 16");
    }
    policy = { ...policy, maxConcurrentRuns: value };
    changed = true;
  }
  const prefixes = [...policy.allowedCwdPrefixes];
  for (const raw of listFlag(args, "allow-cwd")) {
    const clean = normalizeAbsolutePath(resolve(ctx.platform.cwd(), raw));
    if (clean === null || clean === "/")
      return usageError(ctx, `"${raw}" is not an acceptable directory.`);
    if (!prefixes.includes(clean)) prefixes.push(clean);
    changed = true;
  }
  for (const raw of listFlag(args, "deny-cwd")) {
    const clean = normalizeAbsolutePath(resolve(ctx.platform.cwd(), raw));
    const at = clean === null ? -1 : prefixes.indexOf(clean);
    if (at >= 0) prefixes.splice(at, 1);
    changed = true;
  }
  policy = { ...policy, allowedCwdPrefixes: prefixes };

  if (changed) {
    store.save(policy);
    ctx.io.out(`Saved ${store.path}`);
  }
  ctx.io.out(
    `trustOwners        ${policy.trustOwners ? "on  (owner-signed edits apply without `approve`)" : "off"}`,
  );
  if (policy.trustOwners) ctx.io.err(TRUST_OWNERS_WARNING);
  ctx.io.out(`maxConcurrentRuns  ${String(policy.maxConcurrentRuns)}`);
  ctx.io.out(
    `allowedCwdPrefixes ${policy.allowedCwdPrefixes.length === 0 ? "(none: every run is rejected)" : policy.allowedCwdPrefixes.join(", ")}`,
  );
  ctx.io.out("This file never changes because of anything the control plane says.");
  return EXIT_OK;
}
