import { computeActionVersionHash, isProposalRollback } from "@dev-mesh/application";
import {
  ActionDefinitionSchema,
  isCwdAllowed,
  type ActionDefinition,
  type ActionParam,
} from "@dev-mesh/domain/schemas";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { formatDuration } from "../duration";
import { ActionsStore, PolicyStore } from "../storage/policy";
import { EXIT_FAILURE, EXIT_OK, deviceAuth, openSession, reportError, usageError } from "./common";
import { isYes } from "./pair";

type Shown = Pick<
  ActionDefinition,
  "executable" | "argsTemplate" | "paramsSchema" | "cwd" | "timeoutMs"
>;

function paramLine(param: ActionParam): string {
  const flags = [
    param.required ? "required" : `optional, default ${JSON.stringify(param.defaultValue ?? "")}`,
    param.maxLength !== undefined ? `max ${String(param.maxLength)}` : null,
    param.allowLeadingDash === true ? "leading dash allowed" : null,
  ].filter((part) => part !== null);
  return `${param.name}: ${JSON.stringify(param.pattern)} (${flags.join(", ")})`;
}

/**
 * Human-readable old -> new comparison of everything the host approves. Every
 * value goes through `JSON.stringify`, so control characters and terminal
 * escape sequences in a hostile definition are shown as text, not interpreted.
 */
export function renderActionDiff(previous: Shown | null, next: Shown): string[] {
  const lines: string[] = [];
  const row = (label: string, before: string | null, after: string) => {
    if (before === null) lines.push(`  ${label.padEnd(11)} + ${after}`);
    else if (before === after) lines.push(`  ${label.padEnd(11)}   ${after}   (unchanged)`);
    else {
      lines.push(`  ${label.padEnd(11)} - ${before}`);
      lines.push(`  ${" ".repeat(11)} + ${after}`);
    }
  };
  row(
    "executable",
    previous === null ? null : JSON.stringify(previous.executable),
    JSON.stringify(next.executable),
  );
  row(
    "args",
    previous === null ? null : JSON.stringify(previous.argsTemplate),
    JSON.stringify(next.argsTemplate),
  );
  row("cwd", previous === null ? null : JSON.stringify(previous.cwd), JSON.stringify(next.cwd));
  row(
    "timeout",
    previous === null ? null : formatDuration(previous.timeoutMs),
    formatDuration(next.timeoutMs),
  );
  const oldParams = previous === null ? null : previous.paramsSchema.map(paramLine);
  const newParams = next.paramsSchema.map(paramLine);
  if (oldParams !== null && JSON.stringify(oldParams) === JSON.stringify(newParams)) {
    lines.push(`  ${"params".padEnd(11)}   ${String(newParams.length)} parameter(s)   (unchanged)`);
  } else {
    for (const line of oldParams ?? []) lines.push(`  ${"params".padEnd(11)} - ${line}`);
    for (const line of newParams) lines.push(`  ${"params".padEnd(11)} + ${line}`);
    if (newParams.length === 0 && (oldParams ?? []).length === 0) {
      lines.push(`  ${"params".padEnd(11)}   (none)`);
    }
  }
  return lines;
}

/**
 * `dev-mesh approve [<actionId|slug>]`: the host's side of Tier 2. Lists the
 * remote edits of THIS machine's actions that wait for approval, shows exactly
 * what changes against what was approved here, and only on an explicit `y`
 * records the new hash in `actions.json` and tells the control plane. Nothing
 * is executable until then.
 */
export async function approveCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  if (args.positionals.length > 1)
    return usageError(ctx, "usage: dev-mesh approve [<actionId|slug>]");
  const [selector] = args.positionals;
  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;
  const auth = await deviceAuth(credentials);

  const listed = await plane.listActions(auth, { targetDeviceId: credentials.deviceId });
  if (listed.error) return reportError(ctx, listed.error);
  const pending = listed.data.filter(
    (row) =>
      row.approvalStatus === "pending_approval" &&
      (selector === undefined || row.id === selector || row.slug === selector),
  );
  if (pending.length === 0) {
    if (selector !== undefined) {
      ctx.io.err(`error: no action waiting for approval matches "${selector}".`);
      return EXIT_FAILURE;
    }
    ctx.io.out("Nothing is waiting for approval on this machine.");
    return EXIT_OK;
  }

  const devices = await plane.listDevices(auth);
  const names = new Map(
    devices.error ? [] : devices.data.map((device) => [device.id, device.name]),
  );
  const store = new ActionsStore(ctx.home, ctx.now);
  const { policy } = await new PolicyStore(ctx.home).load();
  let failed = 0;

  for (const row of pending) {
    const definition = ActionDefinitionSchema.safeParse(row);
    if (
      !definition.success ||
      (await computeActionVersionHash(definition.data)) !== row.versionHash
    ) {
      ctx.io.err(
        `refusing "${row.slug}" (${row.id}): the stored definition is corrupt or does not match its hash.`,
      );
      failed += 1;
      continue;
    }
    const local = await store.bySlug(row.slug);
    if (local?.actionId !== undefined && local.actionId !== row.id) {
      ctx.io.err(
        `refusing "${row.slug}" (${row.id}): this machine's "${row.slug}" is bound to another action id; the control plane's listing does not match.`,
      );
      failed += 1;
      continue;
    }
    // A human sees the diff, so age alone never blocks; going back in time does.
    const highWater = await store.proposalMark(credentials.deviceId, row.id);
    if (row.proposedAt !== undefined && isProposalRollback(row.proposedAt, highWater)) {
      ctx.io.err(
        `refusing "${row.slug}" (${row.id}): this edit is not newer than what this machine already applied or published (possible rollback to an old proposal). Ask the owner to edit it again.`,
      );
      failed += 1;
      continue;
    }
    const intact = local !== null && (await store.integrity(local));
    ctx.io.out("");
    ctx.io.out(`Action "${row.slug}"  (id ${row.id})`);
    ctx.io.out(
      `Edited remotely by ${JSON.stringify(names.get(row.proposedByDeviceId) ?? row.proposedByDeviceId)}; new hash ${row.versionHash.slice(0, 16)}`,
    );
    ctx.io.out(
      intact
        ? `Compared with what you approved here (hash ${local.approvedVersionHash.slice(0, 16)}):`
        : "NEW to this machine: nothing is approved for it yet.",
    );
    for (const line of renderActionDiff(intact ? local.definition : null, definition.data)) {
      ctx.io.out(line);
    }
    if (!isCwdAllowed(definition.data.cwd, policy.allowedCwdPrefixes)) {
      ctx.io.out(
        "  warning: this cwd is outside allowedCwdPrefixes; runs stay rejected until you allow it (dev-mesh actions policy --allow-cwd <dir>).",
      );
    }
    const answer = await ctx.io.prompt("Approve this change and let owners run it? [y/N] ");
    if (!isYes(answer)) {
      ctx.io.out("Left pending; nothing changed.");
      continue;
    }

    await store.approve(definition.data, {
      actionId: row.id,
      ...(row.proposedAt !== undefined
        ? { proposal: { hostDeviceId: credentials.deviceId, proposedAt: row.proposedAt } }
        : {}),
    });
    const set = await plane.setApprovalStatus(auth, {
      actionId: row.id,
      versionHash: row.versionHash,
      status: "approved",
    });
    if (set.error) {
      ctx.io.err(
        `Approved locally, but the mesh was not updated (${set.error.message}). Run \`dev-mesh approve\` again.`,
      );
      failed += 1;
      continue;
    }
    ctx.io.out(`Approved "${row.slug}". It can run on this machine now.`);
  }
  return failed === 0 ? EXIT_OK : EXIT_FAILURE;
}
