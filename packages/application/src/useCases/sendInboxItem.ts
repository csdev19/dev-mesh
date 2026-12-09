import { encryptPayload } from "@dev-mesh/crypto";
import { classifyArtifact, scanSecrets, type SecretKind } from "@dev-mesh/domain/classifiers";
import { createMeshError } from "@dev-mesh/domain/errors";
import type { IInboxPort } from "@dev-mesh/domain/repositories";
import {
  InboxPayloadSchema,
  MAX_INBOX_PAYLOAD_BYTES,
  type InboxKind,
  type LocalCredentials,
} from "@dev-mesh/domain/schemas";
import { authOf, fail, invalid, ok, type AppResult } from "./shared";

/** Default lifetime of an item that tripped the secret scanner. */
export const SECRET_INBOX_TTL_MS = 2 * 60_000;
/** Default lifetime of any other inbox item. */
export const DEFAULT_INBOX_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * AAD of an inbox ciphertext: `workspaceId:inboxItem:keyVersion`. It pins the
 * record type and key version, so an inbox ciphertext cannot be replayed as
 * another record type or under another key version.
 */
export function inboxItemAad(workspaceId: string, keyVersion: number): string {
  return `${workspaceId}:inboxItem:${keyVersion}`;
}

export interface SendInboxItemDeps {
  readonly inbox: IInboxPort;
  /** Clock for `expiresAt`; defaults to `Date.now`. */
  readonly now?: () => number;
}

export interface SendInboxItemInput {
  /** Any non-revoked device may send, including `guest`. */
  readonly credentials: LocalCredentials;
  readonly text: string;
  readonly repo?: string;
  readonly branch?: string;
  readonly cwd?: string;
  readonly sourceHost?: string;
  readonly title?: string;
  /** Explicit lifetime in ms. Defaults to 2 minutes with a secret, 7 days otherwise. */
  readonly ttlMs?: number;
  /** The human confirmed sending text the scanner flagged as a secret. */
  readonly confirmed?: boolean;
  /** Client-chosen id, so a retried send is idempotent. */
  readonly itemId?: string;
}

export interface SendInboxItemOutput {
  readonly id: string;
  readonly kind: InboxKind;
  readonly expiresAt: number;
  readonly ttlMs: number;
  readonly hasSecret: boolean;
  /** Secret kinds found, never the values. */
  readonly matches: readonly SecretKind[];
  /** `localhost_url` only. */
  readonly port?: number;
  readonly path?: string;
}

/**
 * Classifies and scans the text locally, refuses an unconfirmed secret, then
 * encrypts the payload with the `workspaceKey` (AES-256-GCM, AAD from
 * {@link inboxItemAad}) and sends ciphertext, nonce and `kind` only.
 */
export async function sendInboxItem(
  deps: SendInboxItemDeps,
  input: SendInboxItemInput,
): Promise<AppResult<SendInboxItemOutput>> {
  const { credentials } = input;
  const parsed = InboxPayloadSchema.safeParse({
    text: input.text,
    repo: input.repo,
    branch: input.branch,
    cwd: input.cwd,
    sourceHost: input.sourceHost,
    title: input.title,
  });
  if (!parsed.success) return invalid(`Invalid inbox payload: ${parsed.error.message}`);
  const payload = parsed.data;
  const plaintext = JSON.stringify(payload);
  if (new TextEncoder().encode(plaintext).length > MAX_INBOX_PAYLOAD_BYTES) {
    return invalid(`Inbox payload exceeds ${MAX_INBOX_PAYLOAD_BYTES} bytes`);
  }
  if (input.ttlMs !== undefined && !(Number.isFinite(input.ttlMs) && input.ttlMs > 0)) {
    return invalid("ttlMs must be a positive number of milliseconds");
  }

  const classification = classifyArtifact(payload.text);
  const secrets = scanSecrets(payload.title ? `${payload.text}\n${payload.title}` : payload.text);
  if (secrets.hasSecret && input.confirmed !== true) {
    return fail({
      ...createMeshError("SECRET_CONFIRMATION_REQUIRED"),
      code: "SECRET_CONFIRMATION_REQUIRED",
      matches: secrets.matches,
    });
  }

  const ttlMs = input.ttlMs ?? (secrets.hasSecret ? SECRET_INBOX_TTL_MS : DEFAULT_INBOX_TTL_MS);
  const expiresAt = (deps.now ?? Date.now)() + ttlMs;

  let blob;
  try {
    blob = await encryptPayload(
      credentials.workspaceKey,
      plaintext,
      inboxItemAad(credentials.workspaceId, credentials.keyVersion),
    );
  } catch {
    return invalid("The workspace key is malformed; re-pair this device");
  }

  const sent = await deps.inbox.send(await authOf(credentials), {
    itemId: input.itemId,
    ciphertext: blob.ciphertext,
    nonce: blob.nonce,
    keyVersion: credentials.keyVersion,
    kind: classification.kind,
    sourceDeviceId: credentials.deviceId,
    expiresAt,
  });
  if (sent.error) return fail(sent.error);

  return ok({
    id: sent.data.id,
    kind: classification.kind,
    expiresAt: sent.data.expiresAt ?? expiresAt,
    ttlMs,
    hasSecret: secrets.hasSecret,
    matches: secrets.matches,
    ...(classification.port !== undefined ? { port: classification.port } : {}),
    ...(classification.path !== undefined ? { path: classification.path } : {}),
  });
}
