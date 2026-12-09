import { MeshFailure } from "./errors";

/** Pure Mesh Inbox input checks. The server never parses ciphertext; it only bounds it. */

/** Maximum `ciphertext` length in characters (128 KiB of unpadded base64url). */
export const MAX_CIPHERTEXT_LENGTH = 128 * 1024;
/** 96-bit GCM IV as unpadded base64url. */
export const NONCE_LENGTH = 16;
export const MAX_ITEM_ID_LENGTH = 64;
export const MAX_PROJECT_TAG_LENGTH = 64;
export const MAX_INBOX_PAGE = 50;
export const DEFAULT_INBOX_PAGE = 20;
/** Upper bound for a client-chosen TTL, 30 days. */
export const MAX_INBOX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const ITEM_ID = /^[A-Za-z0-9_-]+$/;

export function validateCiphertext(ciphertext: string, nonce: string): void {
  if (ciphertext.length === 0 || ciphertext.length > MAX_CIPHERTEXT_LENGTH) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `ciphertext must be 1-${MAX_CIPHERTEXT_LENGTH} characters.`,
    );
  }
  if (!BASE64URL.test(ciphertext)) {
    throw new MeshFailure("INVALID_ARGUMENT", "ciphertext must be unpadded base64url.");
  }
  if (nonce.length !== NONCE_LENGTH || !BASE64URL.test(nonce)) {
    throw new MeshFailure("INVALID_ARGUMENT", "nonce must be a 96-bit unpadded base64url IV.");
  }
}

export function validateItemId(itemId: string): void {
  if (itemId.length === 0 || itemId.length > MAX_ITEM_ID_LENGTH || !ITEM_ID.test(itemId)) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `itemId must be 1-${MAX_ITEM_ID_LENGTH} characters of [A-Za-z0-9_-].`,
    );
  }
}

export function validateProjectTag(tag: string): void {
  if (tag.length === 0 || tag.length > MAX_PROJECT_TAG_LENGTH) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `projectTag must be 1-${MAX_PROJECT_TAG_LENGTH} characters.`,
    );
  }
}

export function validateExpiry(expiresAt: number, now: number): void {
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + MAX_INBOX_TTL_MS) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      "expiresAt must be in the future and at most 30 days away.",
    );
  }
}

/** Clamps a requested page size to `1..MAX_INBOX_PAGE`; rejects non-integers and values below 1. */
export function resolvePageSize(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_INBOX_PAGE;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new MeshFailure("INVALID_ARGUMENT", "limit must be a positive integer.");
  }
  return Math.min(limit, MAX_INBOX_PAGE);
}

/** Owner of the workspace, or the device that sent the item, may pin or delete it. */
export function canManageItem(
  device: { _id: string; role: "owner" | "runner" | "guest" },
  item: { sourceDeviceId: string },
): boolean {
  return device.role === "owner" || item.sourceDeviceId === device._id;
}
