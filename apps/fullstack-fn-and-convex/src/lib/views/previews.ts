import type { Device } from "@dev-mesh/domain/schemas";
import type {
  DeviceWithTelemetry,
  DirectoryPreview,
  DirectoryTransport,
  PresenceEntry,
} from "../control-plane/controlPlane";
import { safePreviewUrl } from "./endpoints";
import { formatLastSeen } from "./nodes";

/** A directory row not refreshed for this long is dropped, even when Convex still delivers it. */
export const DIRECTORY_STALE_AFTER_MS = 2 * 60_000;

/** Convex live queries do not re-run as time passes, so freshness is judged here, on every tick. */
export const isDirectoryRowFresh = (updatedAt: number, now: number): boolean =>
  updatedAt > now - DIRECTORY_STALE_AFTER_MS;

export const TRANSPORT_LABEL: Readonly<Record<DirectoryTransport, string>> = {
  tailscale_serve: "Tailscale",
  e2ee_relay: "Relay",
};

export interface PreviewCardView {
  readonly id: string;
  readonly deviceId: string;
  readonly hostName: string;
  readonly hostOnline: boolean;
  readonly port: number;
  readonly label: string;
  readonly projectTag: string | undefined;
  readonly transport: DirectoryTransport;
  readonly transportLabel: string;
  /** Validated `https:` URL, or `null` when the row's URL fails the client-side check. */
  readonly href: string | null;
  /** Full host (and port) of `href`, for showing where the link really goes; `null` without a link. */
  readonly linkHost: string | null;
  readonly updatedAt: number;
  readonly lastSeenLabel: string;
}

export interface BuildPreviewCardsInput {
  readonly previews: readonly DirectoryPreview[];
  readonly devices: readonly DeviceWithTelemetry[];
  readonly presence: readonly PresenceEntry[];
  readonly now: number;
}

/**
 * One card per active, fresh preview of a non-revoked host. Rows of unknown or
 * revoked devices are dropped. Online hosts first, then by host, then by port.
 */
export function buildPreviewCards(input: BuildPreviewCardsInput): PreviewCardView[] {
  const devices = new Map<string, Device>(input.devices.map(({ device }) => [device.id, device]));
  const online = new Set(input.presence.filter((entry) => entry.online).map((e) => e.deviceId));
  const cards: PreviewCardView[] = [];
  for (const preview of input.previews) {
    const device = devices.get(preview.deviceId);
    if (device === undefined || device.revokedAt !== undefined) continue;
    if (!preview.active || !isDirectoryRowFresh(preview.updatedAt, input.now)) continue;
    const href = safePreviewUrl(preview.httpsUrl, preview.transport);
    cards.push({
      id: preview.id,
      deviceId: preview.deviceId,
      hostName: device.name,
      hostOnline: online.has(preview.deviceId),
      port: preview.localPort,
      label: preview.label,
      projectTag: preview.projectTag,
      transport: preview.transport,
      transportLabel: TRANSPORT_LABEL[preview.transport],
      href,
      linkHost: href === null ? null : new URL(href).host,
      updatedAt: preview.updatedAt,
      lastSeenLabel: formatLastSeen(preview.updatedAt, input.now),
    });
  }
  return cards.sort(
    (a, b) =>
      Number(b.hostOnline) - Number(a.hostOnline) ||
      a.hostName.localeCompare(b.hostName) ||
      a.port - b.port,
  );
}

export interface LocalhostItemRef {
  /** Port of the `localhost_url` item's text, when it has an explicit one. */
  readonly port: number | undefined;
  /** `/path?query` of the original URL, `/` when none. */
  readonly path: string | undefined;
  readonly sourceDeviceId: string | undefined;
  /** The decrypted `sourceHost` (a host name the sender typed; matched by device name). */
  readonly sourceHost: string | undefined;
}

/**
 * The "Open Preview" link of a `localhost_url` inbox item: a preview of the
 * ITEM'S OWN host exposing the same port. `localhost:3000` on `goodspeed` says
 * nothing about port 3000 on another machine, so a port match alone never
 * links. The original path is kept, on the preview's origin only.
 */
export function matchPreviewHref(
  item: LocalhostItemRef,
  cards: readonly PreviewCardView[],
): string | null {
  if (item.port === undefined) return null;
  const sourceHost = item.sourceHost?.trim().toLowerCase();
  const card = cards.find(
    (candidate) =>
      candidate.href !== null &&
      candidate.port === item.port &&
      (item.sourceDeviceId !== undefined
        ? candidate.deviceId === item.sourceDeviceId
        : sourceHost !== undefined && candidate.hostName.toLowerCase() === sourceHost),
  );
  if (card?.href == null) return null;
  return withPath(card.href, item.path);
}

function withPath(base: string, path: string | undefined): string {
  if (path === undefined || !path.startsWith("/") || path.startsWith("//")) return base;
  try {
    const joined = new URL(path, base);
    return joined.origin === new URL(base).origin && joined.protocol === "https:"
      ? joined.href
      : base;
  } catch {
    return base;
  }
}

/** Port and path of a `localhost_url` item's text, or `undefined` fields when it has none. */
export function localhostRefOf(text: string): {
  port: number | undefined;
  path: string | undefined;
} {
  try {
    const url = new URL(text.trim());
    if (url.port === "") return { port: undefined, path: undefined };
    const port = Number(url.port);
    return {
      port: Number.isInteger(port) && port > 0 && port < 65_536 ? port : undefined,
      path: `${url.pathname}${url.search}${url.hash}`,
    };
  } catch {
    return { port: undefined, path: undefined };
  }
}
