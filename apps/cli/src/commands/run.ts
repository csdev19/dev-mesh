import { openActionRunOutput, triggerActionRun } from "@dev-mesh/application";
import { ActionSpecSchema, type ActionRun } from "@dev-mesh/domain/schemas";
import { listFlag, type ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { formatDuration } from "../duration";
import {
  EXIT_FAILURE,
  EXIT_OK,
  deviceAuth,
  openSession,
  reportError,
  sanitizeForTerminal,
  usageError,
} from "./common";

const FINAL: ReadonlySet<string> = new Set(["succeeded", "failed", "rejected", "timed_out"]);
/** Time to wait beyond the action's own timeout: queue, claim, kill grace, report. */
const WAIT_MARGIN_MS = 3 * 60_000;

function parseParams(entries: readonly string[]): Record<string, string> | string {
  const params: Record<string, string> = {};
  for (const entry of entries) {
    const at = entry.indexOf("=");
    if (at <= 0) return `--param expects name=value, got "${entry}".`;
    const name = entry.slice(0, at);
    if (Object.hasOwn(params, name)) return `--param "${name}" was given twice.`;
    params[name] = entry.slice(at + 1);
  }
  return params;
}

/**
 * `dev-mesh run <device> <slug> [--param k=v ...] [--wait]` (owner only).
 *
 * Validates the parameters locally, signs the run with this device's Ed25519
 * key (`createSignedActionRun`) and queues it. The target host re-verifies
 * everything and runs only its own approved definition. With `--wait` it
 * follows the status and prints the decrypted tail of the output.
 */
export async function runCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [deviceRef, slug, ...extra] = args.positionals;
  if (deviceRef === undefined || slug === undefined || extra.length > 0) {
    return usageError(ctx, "usage: dev-mesh run <device> <slug> [--param k=v ...] [--wait]");
  }
  const params = parseParams(listFlag(args, "param"));
  if (typeof params === "string") return usageError(ctx, params);

  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;
  if (credentials.role !== "owner") {
    ctx.io.err(
      `error: only an owner device can trigger runs (this device is a ${credentials.role}).`,
    );
    return EXIT_FAILURE;
  }
  const auth = await deviceAuth(credentials);

  const devices = await plane.listDevices(auth);
  if (devices.error) return reportError(ctx, devices.error);
  const active = devices.data.filter((device) => device.revokedAt === undefined);
  const byId = active.filter((device) => device.id === deviceRef);
  const matches = byId.length > 0 ? byId : active.filter((device) => device.name === deviceRef);
  if (matches.length === 0) {
    ctx.io.err(`error: no active device "${deviceRef}". See \`dev-mesh devices\`.`);
    return EXIT_FAILURE;
  }
  if (matches.length > 1) {
    ctx.io.err(
      `error: several devices are named "${deviceRef}"; use an id: ${matches.map((d) => d.id).join(", ")}`,
    );
    return EXIT_FAILURE;
  }
  const target = matches[0] as (typeof matches)[number];
  if (target.role === "guest") {
    ctx.io.err("error: a guest device cannot run actions.");
    return EXIT_FAILURE;
  }

  const catalog = await plane.listActions(auth, { targetDeviceId: target.id });
  if (catalog.error) return reportError(ctx, catalog.error);
  const action = catalog.data.find((row) => row.slug === slug);
  if (action === undefined) {
    ctx.io.err(
      `error: "${target.name}" has no action "${slug}" (it may need \`dev-mesh actions sync\` there).`,
    );
    return EXIT_FAILURE;
  }
  if (action.approvalStatus !== "approved") {
    ctx.io.err(
      `error: "${slug}" is ${action.approvalStatus} on ${target.name}. Run \`dev-mesh approve\` on that machine first.`,
    );
    return EXIT_FAILURE;
  }
  const spec = ActionSpecSchema.parse(action);

  const queued = await triggerActionRun(
    { actions: plane, now: ctx.now },
    { credentials, actionId: action.id, targetDeviceId: target.id, definition: spec, params },
  );
  if (queued.error) return reportError(ctx, queued.error);
  ctx.io.out(`Queued run ${queued.data.runId} of "${slug}" on ${target.name}.`);
  if (!args.flags.has("wait")) {
    ctx.io.out("Follow it with --wait, or see `dev-mesh status`.");
    return EXIT_OK;
  }

  const deadline = ctx.now() + action.timeoutMs + WAIT_MARGIN_MS;
  let last: string | null = null;
  for (;;) {
    const page = await plane.listRuns(auth, { targetDeviceId: target.id, limit: 50 });
    if (page.error) return reportError(ctx, page.error);
    const run = page.data.runs.find((candidate) => candidate.runId === queued.data.runId);
    if (run !== undefined && run.status !== last) {
      last = run.status;
      ctx.io.out(`status: ${run.status}`);
    }
    if (run !== undefined && FINAL.has(run.status)) return report(run, credentials, ctx);
    if (ctx.now() > deadline) {
      ctx.io.err("error: gave up waiting; the run may still finish. See `dev-mesh status`.");
      return EXIT_FAILURE;
    }
    await ctx.sleep(ctx.pollIntervalMs);
  }
}

async function report(
  run: ActionRun,
  credentials: { readonly workspaceKey: string; readonly keyVersion: number },
  ctx: CliContext,
): Promise<number> {
  const took =
    run.startedAt !== undefined && run.finishedAt !== undefined
      ? ` in ${formatDuration(run.finishedAt - run.startedAt)}`
      : "";
  const detail =
    run.status === "rejected"
      ? ` (${run.rejectionReason ?? "no reason given"})`
      : run.exitCode !== undefined
        ? ` (exit ${String(run.exitCode)})`
        : "";
  ctx.io.out(`${run.status}${detail}${took}`);
  const opened = await openActionRunOutput(
    { [credentials.keyVersion]: credentials.workspaceKey },
    run,
  );
  if (opened.error) {
    ctx.io.out(
      "(the output was sealed with a key this device does not hold; run `dev-mesh sync-key`)",
    );
  } else if (opened.data !== null) {
    ctx.io.out("--- output (last 16 KB) ---");
    ctx.io.out(sanitizeForTerminal(opened.data).replace(/\n+$/, ""));
    ctx.io.out("--- end ---");
  }
  return run.status === "succeeded" ? EXIT_OK : EXIT_FAILURE;
}
