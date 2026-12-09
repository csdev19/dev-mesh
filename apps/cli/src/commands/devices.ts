import { signKeyFingerprint } from "@dev-mesh/crypto";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import type { TrustVerdict } from "../storage/trustCache";
import { EXIT_OK, deviceAuth, openSession, reportError, trustStore } from "./common";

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
  const verdicts = await trustStore(ctx).classify(devices.data);

  ctx.io.out(
    `Workspace "${workspace.data.name}" (key version ${String(workspace.data.keyVersion)})`,
  );
  const fingerprints = new Map(
    await Promise.all(
      devices.data
        .filter((device) => device.role === "owner")
        .map(
          async (device) => [device.id, await signKeyFingerprint(device.signPublicKey)] as const,
        ),
    ),
  );
  const rows = devices.data.map((device) => [
    device.id === credentials.deviceId ? "*" : " ",
    device.id,
    device.name,
    device.role,
    device.platform,
    `v${String(device.keyVersion)}`,
    statusOf(device, verdicts[device.id], credentials.deviceId),
    fingerprints.get(device.id) ?? "",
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
  ctx.io.out("(* = this device; the last column is an owner's key fingerprint)");
  if (rows.some((row) => row[6] === "unverified")) {
    ctx.io.out(
      "unverified: this machine never confirmed that device's keys through a pairing. " +
        "A rotation is refused while one is active; revoke it, or pair it from this machine. " +
        "To accept runs signed by another owner device, compare its fingerprint and run `dev-mesh trust <deviceId>`.",
    );
  }
  if (rows.some((row) => row[6] === "KEYS CHANGED")) {
    ctx.io.out(
      "KEYS CHANGED: the control plane reports different keys than the ones verified at pairing. " +
        "Do not trust that device; revoke it.",
    );
  }

  const pending = await plane.getPendingWorkspaceKey(auth);
  if (pending.error === null && pending.data !== null) {
    ctx.io.out("A rotated workspace key is waiting for this device: run `dev-mesh sync-key`.");
  }
  return EXIT_OK;
}

function statusOf(
  device: { id: string; revokedAt?: number | undefined },
  verdict: TrustVerdict | undefined,
  selfId: string,
): string {
  if (device.revokedAt !== undefined) return "revoked";
  if (device.id === selfId) return "active";
  if (verdict === "key-changed") return "KEYS CHANGED";
  return verdict === "verified" ? "active" : "unverified";
}
