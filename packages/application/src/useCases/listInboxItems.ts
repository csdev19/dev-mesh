import { decryptPayloadText } from "@dev-mesh/crypto";
import type { IInboxPort } from "@dev-mesh/domain/repositories";
import {
  InboxPayloadSchema,
  type InboxItemRecord,
  type InboxKind,
  type InboxPayload,
  type LocalCredentials,
} from "@dev-mesh/domain/schemas";
import { inboxItemAad } from "./sendInboxItem";
import { authOf, fail, ok, type AppResult } from "./shared";

export const MAX_INBOX_PAGE_SIZE = 50;

export interface ListInboxItemsDeps {
  readonly inbox: IInboxPort;
}

export interface ListInboxItemsInput {
  readonly credentials: LocalCredentials;
  /**
   * Older `workspaceKey`s by `keyVersion` that this device still holds. The
   * current key from `credentials` is always included.
   */
  readonly workspaceKeys?: Readonly<Record<number, string>>;
  readonly cursor?: string;
  /** 1 to 50; defaults to 50. */
  readonly limit?: number;
}

export type UnreadableReason = "unknown_key_version" | "decrypt_failed" | "invalid_payload";

interface InboxItemViewBase {
  readonly id: string;
  readonly kind: InboxKind;
  readonly keyVersion: number;
  readonly pinned: boolean;
  readonly createdAt: number;
  readonly expiresAt?: number | undefined;
  readonly sourceDeviceId?: string | undefined;
}

/** A decrypted item, or one flagged as unreadable (rotated key, tampering). */
export type InboxItemView =
  | (InboxItemViewBase & { readonly readable: true; readonly payload: InboxPayload })
  | (InboxItemViewBase & { readonly readable: false; readonly reason: UnreadableReason });

export interface ListInboxItemsOutput {
  /** Newest first. */
  readonly items: readonly InboxItemView[];
  readonly nextCursor?: string | undefined;
}

async function openItem(
  record: InboxItemRecord,
  workspaceId: string,
  keys: Readonly<Record<number, string>>,
): Promise<InboxItemView> {
  const base: InboxItemViewBase = {
    id: record.id,
    kind: record.kind,
    keyVersion: record.keyVersion,
    pinned: record.pinned,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    sourceDeviceId: record.sourceDeviceId,
  };
  const key = keys[record.keyVersion];
  if (key === undefined) return { ...base, readable: false, reason: "unknown_key_version" };
  const opened = await decryptPayloadText(
    key,
    record.ciphertext,
    record.nonce,
    inboxItemAad(workspaceId, record.keyVersion),
  );
  if (opened.error) return { ...base, readable: false, reason: "decrypt_failed" };
  let json: unknown;
  try {
    json = JSON.parse(opened.data);
  } catch {
    return { ...base, readable: false, reason: "invalid_payload" };
  }
  const payload = InboxPayloadSchema.safeParse(json);
  return payload.success
    ? { ...base, readable: true, payload: payload.data }
    : { ...base, readable: false, reason: "invalid_payload" };
}

/**
 * Fetches one page and decrypts what this device holds a key for. An item
 * under an unknown, rotated or tampered key is returned flagged, not dropped
 * and not an error, so one bad row never hides the rest of the inbox.
 */
export async function listInboxItems(
  deps: ListInboxItemsDeps,
  input: ListInboxItemsInput,
): Promise<AppResult<ListInboxItemsOutput>> {
  const { credentials } = input;
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? MAX_INBOX_PAGE_SIZE), 1),
    MAX_INBOX_PAGE_SIZE,
  );
  const page = await deps.inbox.list(await authOf(credentials), {
    cursor: input.cursor,
    limit,
  });
  if (page.error) return fail(page.error);

  const keys: Record<number, string> = {
    ...input.workspaceKeys,
    [credentials.keyVersion]: credentials.workspaceKey,
  };
  const items = await Promise.all(
    page.data.items.map((record) => openItem(record, credentials.workspaceId, keys)),
  );
  return ok({ items, nextCursor: page.data.nextCursor });
}
