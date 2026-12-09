import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { TrustCacheStore } from "../storage/trustCache";
import { EXIT_OK, deviceAuth, openSession, reportError } from "./common";

/** `dev-mesh devices`: lists every device of the workspace, revoked ones included. */
export async function devicesCommand(_args: ParsedArgs, ctx: CliContext): Promise<number> {
  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;
  const auth = await deviceAuth(credentials);

  const [workspace, devices] = await Promise.all([
    plane.getWorkspace(auth),
    plane.listDevices(auth),
  ]);
  if (workspace.error) return reportError(ctx, workspace.error);
  if (devices.error) return reportError(ctx, devices.error);
  const verdicts = await new TrustCacheStore(ctx.home).observe(devices.data, ctx.now());

  ctx.io.out(
    `Workspace "${workspace.data.name}" (key version ${String(workspace.data.keyVersion)})`,
  );
  const rows = devices.data.map((device) => [
    device.id === credentials.deviceId ? "*" : " ",
    device.id,
    device.name,
    device.role,
    device.platform,
    `v${String(device.keyVersion)}`,
    device.revokedAt !== undefined
      ? "revoked"
      : verdicts[device.id] === "key-changed"
        ? "KEYS CHANGED"
        : "active",
  ]);
  const widths = rows.reduce<number[]>(
    (acc, row) => row.map((cell, i) => Math.max(acc[i] ?? 0, cell.length)),
    [],
  );
  for (const row of rows) {
    ctx.io.out(
      row
        .map((cell, i) => cell.padEnd(widths[i] ?? 0))
        .join("  ")
        .trimEnd(),
    );
  }
  ctx.io.out("(* = this device)");

  const pending = await plane.getPendingWorkspaceKey(auth);
  if (pending.error === null && pending.data !== null) {
    ctx.io.out("A rotated workspace key is waiting for this device: run `dev-mesh sync-key`.");
  }
  return EXIT_OK;
}
