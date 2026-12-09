import type { Device, DeviceCapability, DeviceRole, Platform } from "@dev-mesh/domain/schemas";
import type { DeviceWithTelemetry, PresenceEntry } from "../control-plane/controlPlane";

export type NodeStatus = "online" | "offline" | "revoked";
export type MeterLevel = "ok" | "warn" | "high";

/** Telemetry older than this is shown dimmed: the host stopped reporting. */
export const TELEMETRY_STALE_MS = 5 * 60_000;

export interface NodeMetrics {
  readonly cpuPct: number;
  readonly memPct: number;
  /** `null` when the host has no GPU or reports no utilisation. */
  readonly gpuPct: number | null;
  readonly gpuAvailable: boolean;
  readonly activeRuns: number;
  readonly updatedAt: number;
  readonly stale: boolean;
}

export interface NodeView {
  readonly id: string;
  readonly name: string;
  readonly role: DeviceRole;
  readonly platform: Platform;
  readonly arch: string | undefined;
  readonly status: NodeStatus;
  readonly isSelf: boolean;
  readonly capabilities: readonly DeviceCapability[];
  readonly tailscaleHost: string | undefined;
  /** Epoch ms of the last disconnect, for an offline device. */
  readonly lastSeenAt: number | undefined;
  readonly metrics: NodeMetrics | null;
  readonly revokedAt: number | undefined;
  /** The device's signing public key; its fingerprint is what an owner compares out-of-band. */
  readonly signPublicKey: string;
}

export const clampPct = (value: number): number =>
  Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0;

export function meterLevel(pct: number): MeterLevel {
  const value = clampPct(pct);
  if (value >= 90) return "high";
  if (value >= 70) return "warn";
  return "ok";
}

export interface BuildNodeViewsInput {
  readonly devices: readonly DeviceWithTelemetry[];
  readonly presence: readonly PresenceEntry[];
  readonly selfDeviceId: string;
  readonly now: number;
}

/**
 * Joins the device list, the live presence list and the stored telemetry into
 * one row per device. This browser counts as online while the app is open, even
 * before its first heartbeat lands. Order: this device, other online devices,
 * offline devices, revoked devices; by name inside each group.
 */
export function buildNodeViews(input: BuildNodeViewsInput): NodeView[] {
  const presenceById = new Map(input.presence.map((entry) => [entry.deviceId, entry]));
  const views = input.devices.map(({ device, telemetry }): NodeView => {
    const isSelf = device.id === input.selfDeviceId;
    const presence = presenceById.get(device.id);
    const status = statusOf(device, presence, isSelf);
    return {
      id: device.id,
      name: device.name,
      role: device.role,
      platform: device.platform,
      arch: device.arch,
      status,
      isSelf,
      capabilities: device.capabilities,
      tailscaleHost: device.tailscaleHost,
      signPublicKey: device.signPublicKey,
      lastSeenAt:
        status === "offline" && presence !== undefined && presence.lastDisconnected > 0
          ? presence.lastDisconnected
          : undefined,
      metrics:
        telemetry === undefined
          ? null
          : {
              cpuPct: clampPct(telemetry.cpuPct),
              memPct: clampPct(telemetry.memPct),
              gpuPct:
                telemetry.gpuAvailable && telemetry.gpuUtilPct !== undefined
                  ? clampPct(telemetry.gpuUtilPct)
                  : null,
              gpuAvailable: telemetry.gpuAvailable,
              activeRuns: telemetry.activeRuns,
              updatedAt: telemetry.updatedAt,
              stale: input.now - telemetry.updatedAt > TELEMETRY_STALE_MS,
            },
      revokedAt: device.revokedAt,
    };
  });
  return views.sort(compareNodes);
}

function statusOf(
  device: Device,
  presence: PresenceEntry | undefined,
  isSelf: boolean,
): NodeStatus {
  if (device.revokedAt !== undefined) return "revoked";
  if (presence?.online === true) return "online";
  return isSelf ? "online" : "offline";
}

const GROUP_RANK: Record<NodeStatus, number> = { online: 1, offline: 2, revoked: 3 };

function compareNodes(a: NodeView, b: NodeView): number {
  const rank = (node: NodeView) =>
    node.isSelf && node.status !== "revoked" ? 0 : GROUP_RANK[node.status];
  return rank(a) - rank(b) || a.name.localeCompare(b.name);
}

/** "just now", "5m ago", "3h ago", "2d ago". */
export function formatLastSeen(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** Who may be revoked from this screen: any other active device, owner role only. */
export function canRevokeNode(node: NodeView, viewerRole: DeviceRole): boolean {
  return viewerRole === "owner" && !node.isSelf && node.status !== "revoked";
}
