import { getPendingJoin, openPairing, approveJoin, rejectJoin } from "@dev-mesh/application";
import { DeviceRoleSchema } from "@dev-mesh/domain/schemas";
import { renderUnicodeCompact } from "uqr";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { TrustCacheStore } from "../storage/trustCache";
import {
  EXIT_FAILURE,
  EXIT_OK,
  deviceAuth,
  hasFlag,
  openSession,
  reportError,
  stringFlag,
  usageError,
  type Session,
} from "./common";

/** True when the human typed yes. Anything else, including EOF, is a no. */
export function isYes(answer: string): boolean {
  return /^y(es)?$/i.test(answer.trim());
}

/**
 * `dev-mesh pair [--qr | --no-qr] [--role owner|runner|guest]`
 *
 * Opens a 5-minute pairing window, shows the code (and an ASCII QR of the
 * invite link), waits for a device to join, then shows the 4-digit SAS and
 * asks the human to confirm it matches the other screen before approving.
 */
export async function pairCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const role = DeviceRoleSchema.safeParse(stringFlag(args, "role") ?? "runner");
  if (!role.success) return usageError(ctx, "--role must be owner, runner or guest");

  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;

  const opened = await openPairing({ pairing: plane }, { credentials });
  if (opened.error) return reportError(ctx, opened.error);
  const { code, inviteUri, sessionId, expiresAt } = opened.data;

  ctx.io.out(`Pairing code: ${code}   (valid until ${new Date(expiresAt).toLocaleTimeString()})`);
  ctx.io.out(`On the other device run: dev-mesh join ${code} --convex ${credentials.convexUrl}`);
  if (!hasFlag(args, "no-qr")) {
    ctx.io.out("Or scan this QR code with the Dev Mesh app:");
    ctx.io.out(renderUnicodeCompact(inviteUri));
    ctx.io.out(inviteUri);
  }
  ctx.io.out("Waiting for a device to join...");

  for (;;) {
    const view = await getPendingJoin({ pairing: plane }, { credentials, sessionId, code });
    if (view.error) return reportError(ctx, view.error);
    const { status, pendingDevice, sas, sasMatches } = view.data;

    if (status === "cancelled" || status === "expired") {
      ctx.io.err(`The pairing session is ${status}. Run \`dev-mesh pair\` again.`);
      return EXIT_FAILURE;
    }
    if (pendingDevice === null) {
      if (ctx.now() > expiresAt) {
        ctx.io.err("The pairing session expired. Run `dev-mesh pair` again.");
        return EXIT_FAILURE;
      }
      await ctx.sleep(ctx.pollIntervalMs);
      continue;
    }

    if (!sasMatches) {
      ctx.io.err(
        "The join request does not match its verification digits: it may have been tampered with.",
      );
      await rejectJoin({ pairing: plane }, { credentials, sessionId });
      return EXIT_FAILURE;
    }

    ctx.io.out("");
    ctx.io.out(
      `"${pendingDevice.name}" (${pendingDevice.platform}) wants to join as ${role.data}.`,
    );
    ctx.io.out(`Verification digits: ${sas ?? ""}`);
    const answer = await ctx.io.prompt(
      "Do the same digits appear on that device? Approve only if they match. [y/N] ",
    );
    if (!isYes(answer)) {
      await rejectJoin({ pairing: plane }, { credentials, sessionId });
      ctx.io.out("Rejected. The join request was cancelled.");
      return EXIT_FAILURE;
    }

    const approved = await approveJoin(
      { workspaces: plane, pairing: plane },
      { credentials, sessionId, code, assignedRole: role.data },
    );
    if (approved.error) return reportError(ctx, approved.error);

    await pinKnownDevices(ctx, session);
    ctx.io.out(`Approved "${approved.data.deviceName}" as ${approved.data.assignedRole}.`);
    return EXIT_OK;
  }
}

async function pinKnownDevices(ctx: CliContext, { credentials, plane }: Session): Promise<void> {
  const listed = await plane.listDevices(await deviceAuth(credentials));
  if (listed.error === null) {
    await new TrustCacheStore(ctx.home).observe(listed.data, ctx.now());
  }
}
