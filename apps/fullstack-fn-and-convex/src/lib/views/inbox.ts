import { scanSecrets, type SecretKind } from "@dev-mesh/domain/classifiers";
import type { InboxKind } from "@dev-mesh/domain/schemas";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import type { InboxItemView, UnreadableReason } from "@dev-mesh/application";
import { canManageInboxItem } from "../roles/gating";
import { localhostRefOf, matchPreviewHref, type PreviewCardView } from "./previews";

export const KIND_LABEL: Readonly<Record<InboxKind, string>> = {
  url: "url",
  localhost_url: "localhost",
  command: "command",
  code: "code",
  json: "json",
  diff: "diff",
  error: "error",
  note: "note",
};

export const KIND_ORDER: readonly InboxKind[] = [
  "localhost_url",
  "url",
  "command",
  "diff",
  "code",
  "json",
  "error",
  "note",
];

export const UNREADABLE_MESSAGE: Readonly<Record<UnreadableReason, string>> = {
  unknown_key_version:
    "Encrypted with a workspace key this device does not hold, for example from before it was paired or after a rotation. Sync the key from an owner device.",
  decrypt_failed: "Could not be decrypted with this device's key. It may have been altered.",
  invalid_payload: "Decrypted, but the content is not a valid inbox item.",
};

const PREVIEW_CHARS = 280;
const PREVIEW_LINES = 6;

export interface InboxRow {
  readonly id: string;
  readonly kind: InboxKind;
  readonly kindLabel: string;
  readonly readable: boolean;
  readonly title: string | undefined;
  /** Full decrypted text; `undefined` for an unreadable item. */
  readonly text: string | undefined;
  readonly preview: string | undefined;
  readonly truncated: boolean;
  /** Reason, in plain words, for an unreadable item. */
  readonly unreadableMessage: string | undefined;
  readonly hasSecret: boolean;
  readonly secretKinds: readonly SecretKind[];
  readonly pinned: boolean;
  readonly createdAt: number;
  readonly expiresAt: number | undefined;
  /** Countdown for an item that will be deleted; `null` when pinned or without expiry. */
  readonly ttl: Ttl | null;
  readonly sourceName: string | undefined;
  readonly isMine: boolean;
  readonly canManage: boolean;
  /**
   * `localhost_url` items only: an https link to the same port on the item's own
   * host, when that host currently exposes it. Drives the "Open Preview" button.
   */
  readonly previewHref: string | null;
}

export interface Ttl {
  readonly remainingMs: number;
  readonly expired: boolean;
  readonly label: string;
}

/** "1m 05s", "3h 12m", "2d 4h"; "expired" once the time is up. */
export function formatTtl(remainingMs: number): string {
  if (remainingMs <= 0) return "expired";
  const totalSeconds = Math.ceil(remainingMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes}m ${String(totalSeconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function ttlOf(expiresAt: number | undefined, pinned: boolean, now: number): Ttl | null {
  if (pinned || expiresAt === undefined) return null;
  const remainingMs = expiresAt - now;
  return { remainingMs, expired: remainingMs <= 0, label: formatTtl(remainingMs) };
}

function previewOf(text: string): { preview: string; truncated: boolean } {
  const lines = text.split("\n");
  let preview = lines.slice(0, PREVIEW_LINES).join("\n");
  let truncated = lines.length > PREVIEW_LINES;
  if (preview.length > PREVIEW_CHARS) {
    preview = preview.slice(0, PREVIEW_CHARS);
    truncated = true;
  }
  return { preview: truncated ? `${preview.trimEnd()}…` : preview, truncated };
}

export interface BuildInboxRowsInput {
  readonly items: readonly InboxItemView[];
  /** Device names by id, for the "from" label. */
  readonly deviceNames: ReadonlyMap<string, string>;
  readonly self: { readonly deviceId: string; readonly role: DeviceRole };
  readonly now: number;
  /** Live previews (already fresh and active); omit to render no "Open Preview" link. */
  readonly previews?: readonly PreviewCardView[] | undefined;
}

/**
 * One row per item. A secret is detected again on the decrypted text (the control
 * plane never sees it), so the warning badge works for items sent by any device.
 * Pinned items first, then newest first; the page order is otherwise kept.
 */
export function buildInboxRows(input: BuildInboxRowsInput): InboxRow[] {
  const rows = input.items.map((item): InboxRow => {
    const source = item.sourceDeviceId;
    const base = {
      id: item.id,
      kind: item.kind,
      kindLabel: KIND_LABEL[item.kind],
      pinned: item.pinned,
      createdAt: item.createdAt,
      expiresAt: item.expiresAt,
      ttl: ttlOf(item.expiresAt, item.pinned, input.now),
      sourceName: source === undefined ? undefined : input.deviceNames.get(source),
      isMine: source === input.self.deviceId,
      canManage: canManageInboxItem(input.self.role, input.self.deviceId, source),
    };
    if (!item.readable) {
      return {
        ...base,
        readable: false,
        title: undefined,
        text: undefined,
        preview: undefined,
        truncated: false,
        unreadableMessage: UNREADABLE_MESSAGE[item.reason],
        hasSecret: false,
        secretKinds: [],
        previewHref: null,
      };
    }
    const { text, title } = item.payload;
    const secrets = scanSecrets(title ? `${text}\n${title}` : text);
    const { preview, truncated } = previewOf(text);
    return {
      ...base,
      readable: true,
      title,
      text,
      preview,
      truncated,
      unreadableMessage: undefined,
      hasSecret: secrets.hasSecret,
      secretKinds: secrets.matches,
      previewHref:
        item.kind === "localhost_url"
          ? matchPreviewHref(
              {
                ...localhostRefOf(text),
                sourceDeviceId: source,
                sourceHost: item.payload.sourceHost,
              },
              input.previews ?? [],
            )
          : null,
    };
  });
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => Number(b.row.pinned) - Number(a.row.pinned) || a.index - b.index)
    .map(({ row }) => row);
}

export type InboxFilter = InboxKind | "all" | "pinned";

export function filterRows(rows: readonly InboxRow[], filter: InboxFilter): InboxRow[] {
  if (filter === "all") return [...rows];
  if (filter === "pinned") return rows.filter((row) => row.pinned);
  return rows.filter((row) => row.kind === filter);
}

/** Filters worth showing: only kinds present, in a fixed order, with their counts. */
export function filterOptions(
  rows: readonly InboxRow[],
): { filter: InboxFilter; label: string; count: number }[] {
  const options: { filter: InboxFilter; label: string; count: number }[] = [
    { filter: "all", label: "all", count: rows.length },
  ];
  const pinned = rows.filter((row) => row.pinned).length;
  if (pinned > 0) options.push({ filter: "pinned", label: "pinned", count: pinned });
  for (const kind of KIND_ORDER) {
    const count = rows.filter((row) => row.kind === kind).length;
    if (count > 0) options.push({ filter: kind, label: KIND_LABEL[kind], count });
  }
  return options;
}
