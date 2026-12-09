import type { Device, DeviceRole } from "@dev-mesh/domain/schemas";
import type {
  DeviceWithTelemetry,
  DirectorySession,
  DirectoryTransport,
  PresenceEntry,
} from "../control-plane/controlPlane";
import { can } from "../roles/gating";
import { resolveRoutes, type AttachRoute } from "../dataPlane/route";
import { formatLastSeen } from "./nodes";
import { isDirectoryRowFresh, TRANSPORT_LABEL } from "./previews";

export interface SessionRowView {
  readonly id: string;
  readonly tmuxName: string;
  readonly windows: number;
  readonly attachedClients: number;
  readonly transport: DirectoryTransport;
  readonly transportLabel: string;
  readonly updatedAt: number;
  readonly lastSeenLabel: string;
  /** Routes to try, preferred first; empty when no valid endpoint is known. */
  readonly routes: readonly AttachRoute[];
  /** An owner on a reachable host with a usable endpoint. Never true for a guest or runner. */
  readonly canAttach: boolean;
  /** Why Attach is unavailable, in plain words; `undefined` when it is available. */
  readonly attachBlockedReason: string | undefined;
}

export interface SessionHostGroup {
  readonly deviceId: string;
  readonly hostName: string;
  readonly online: boolean;
  readonly role: DeviceRole;
  /** The host's Ed25519 key as the control plane lists it: the initiator checks the runner against it. */
  readonly signPublicKey: string;
  readonly sessions: readonly SessionRowView[];
}

export interface BuildSessionGroupsInput {
  readonly sessions: readonly DirectorySession[];
  readonly devices: readonly DeviceWithTelemetry[];
  readonly presence: readonly PresenceEntry[];
  readonly self: { readonly deviceId: string; readonly role: DeviceRole };
  readonly now: number;
  /** Relay endpoint from workspace configuration, when the directory has none. */
  readonly configuredRelayUrl?: string | undefined;
}

export const GUEST_TERMINAL_MESSAGE = "Terminals are for owner devices only.";

/**
 * Sessions grouped by host. Stale rows (not refreshed for 2 minutes) are dropped
 * HERE as well as by the query, because a live query does not re-run as time
 * passes. Rows of unknown or revoked devices never appear. Online hosts first.
 */
export function buildSessionGroups(input: BuildSessionGroupsInput): SessionHostGroup[] {
  const devices = new Map<string, Device>(input.devices.map(({ device }) => [device.id, device]));
  const online = new Set(input.presence.filter((entry) => entry.online).map((e) => e.deviceId));
  const fresh = input.sessions.filter((row) => isDirectoryRowFresh(row.updatedAt, input.now));
  const mayOpen = can(input.self.role, "openTerminal");

  const byHost = new Map<string, DirectorySession[]>();
  for (const row of fresh) {
    const device = devices.get(row.deviceId);
    if (device === undefined || device.revokedAt !== undefined) continue;
    byHost.set(row.deviceId, [...(byHost.get(row.deviceId) ?? []), row]);
  }

  const groups = [...byHost.entries()].map(([deviceId, rows]): SessionHostGroup => {
    const device = devices.get(deviceId) as Device;
    const hostOnline = online.has(deviceId);
    const sessions = rows
      .map((row): SessionRowView => {
        const routes = resolveRoutes({
          session: row,
          sessions: fresh,
          configuredRelayUrl: input.configuredRelayUrl,
          now: input.now,
        });
        const blocked = !mayOpen
          ? GUEST_TERMINAL_MESSAGE
          : !hostOnline
            ? `${device.name} is offline.`
            : routes.length === 0
              ? "No valid endpoint is published for this session."
              : undefined;
        return {
          id: row.id,
          tmuxName: row.tmuxName,
          windows: row.windows,
          attachedClients: row.attachedClients,
          transport: row.transport,
          transportLabel: TRANSPORT_LABEL[row.transport],
          updatedAt: row.updatedAt,
          lastSeenLabel: formatLastSeen(row.updatedAt, input.now),
          routes,
          canAttach: blocked === undefined,
          attachBlockedReason: blocked,
        };
      })
      .sort((a, b) => a.tmuxName.localeCompare(b.tmuxName));
    return {
      deviceId,
      hostName: device.name,
      online: hostOnline,
      role: device.role,
      signPublicKey: device.signPublicKey,
      sessions,
    };
  });
  return groups.sort(
    (a, b) => Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName),
  );
}
