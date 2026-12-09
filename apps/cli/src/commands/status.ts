import type { DeviceAuth } from "@dev-mesh/domain/repositories";
import type { Device } from "@dev-mesh/domain/schemas";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { formatDuration } from "../duration";
import type { ConvexControlPlane, StoredTelemetry } from "../transport/convexControlPlane";
import { EXIT_OK, deviceAuth, openSession, reportError } from "./common";

/** Telemetry older than this is shown as stale: the device probably stopped reporting. */
const STALE_TELEMETRY_MS = 5 * 60_000;

function formatTelemetry(telemetry: StoredTelemetry | undefined, now: number): string {
  if (telemetry === undefined) return "no telemetry";
  const gpu = telemetry.gpuAvailable
    ? ` gpu ${telemetry.gpuUtilPct !== undefined ? `${String(Math.round(telemetry.gpuUtilPct))}%` : "yes"}`
    : "";
  const stale = now - telemetry.updatedAt > STALE_TELEMETRY_MS ? " (stale)" : "";
  return `cpu ${String(Math.round(telemetry.cpuPct))}% mem ${String(Math.round(telemetry.memPct))}%${gpu} runs ${String(telemetry.activeRuns)}${stale}`;
}

/** How many recent runs `status` shows. */
const RECENT_RUNS = 8;

/** Best effort: a failure here never fails `status`. */
async function printRecentRuns(
  ctx: CliContext,
  plane: ConvexControlPlane,
  auth: DeviceAuth,
  devices: readonly Device[],
): Promise<void> {
  try {
    const [page, actions] = await Promise.all([
      plane.listRuns(auth, { limit: RECENT_RUNS }),
      plane.listActions(auth),
    ]);
    if (page.error) return void ctx.io.out(`(recent runs unavailable: ${page.error.message})`);
    if (page.data.runs.length === 0) return;
    const slugs = new Map(actions.error ? [] : actions.data.map((row) => [row.id, row.slug]));
    const names = new Map(devices.map((device) => [device.id, device.name]));
    const now = ctx.now();
    ctx.io.out("");
    ctx.io.out("Recent runs:");
    const rows = page.data.runs.map((run) => [
      slugs.get(run.actionId) ?? "(removed action)",
      `on ${names.get(run.targetDeviceId) ?? run.targetDeviceId}`,
      run.status === "rejected" ? `rejected: ${run.rejectionReason ?? "?"}` : run.status,
      run.exitCode !== undefined ? `exit ${String(run.exitCode)}` : "",
      `${formatDuration(now - run.issuedAt)} ago`,
    ]);
    const widths = rows.reduce<number[]>(
      (acc, row) => row.map((cell, i) => Math.max(acc[i] ?? 0, cell.length)),
      [],
    );
    for (const row of rows) {
      ctx.io.out(
        `  ${row
          .map((cell, i) => cell.padEnd(widths[i] ?? 0))
          .join("  ")
          .trimEnd()}`,
      );
    }
  } catch {
    ctx.io.out("(recent runs unavailable)");
  }
}

/** `dev-mesh status`: online/offline of every active device and its last telemetry. */
export async function statusCommand(_args: ParsedArgs, ctx: CliContext): Promise<number> {
  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;
  const auth = await deviceAuth(credentials);

  const [devices, presence, telemetry] = await Promise.all([
    plane.listDevices(auth),
    plane.listPresence(auth),
    plane.listTelemetry(auth),
  ]);
  if (devices.error) return reportError(ctx, devices.error);
  if (presence.error) return reportError(ctx, presence.error);
  if (telemetry.error) return reportError(ctx, telemetry.error);

  const online = new Map(presence.data.map((entry) => [entry.deviceId, entry]));
  const now = ctx.now();
  const rows = devices.data
    .filter((device) => device.revokedAt === undefined)
    .map((device) => {
      const entry = online.get(device.id);
      const state = entry?.online
        ? "online"
        : entry !== undefined && entry.lastDisconnected > 0
          ? `offline (${formatDuration(now - entry.lastDisconnected)} ago)`
          : "offline";
      return [
        device.id === credentials.deviceId ? "*" : " ",
        device.name,
        device.role,
        state,
        formatTelemetry(telemetry.data[device.id], now),
        device.tailscaleHost ?? "",
      ];
    });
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
  ctx.io.out("(* = this device; a device is online while `dev-mesh up` runs on it)");
  await printRecentRuns(ctx, plane, auth, devices.data);
  return EXIT_OK;
}
