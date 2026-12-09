import {
  base64urlDecode,
  base64urlEncode,
  canonicalJson,
  signCanonical,
  verifyCanonical,
} from "@dev-mesh/crypto";
import { z } from "zod";
import type { ActionSignerKey, NonceCache } from "../useCases/actionAuth";

/** Domain separation: a signature over a ticket is never valid for any other message. */
export const ATTACH_TICKET_DOMAIN = "attach-ticket/v1" as const;
/** A ticket authorises one attach; it must be minted right before use. */
export const ATTACH_TICKET_MAX_TTL_MS = 60_000;
export const ATTACH_TICKET_DEFAULT_TTL_MS = 30_000;
/** How far a verifier's clock may trail the issuer's before `issuedAt` looks like the future. */
export const ATTACH_TICKET_CLOCK_SKEW_MS = 5_000;
const MAX_TICKET_CHARS = 4096;
const NONCE_BYTES = 16;

export type AttachPurpose = "pty" | "preview";

export interface AttachTicketBody {
  readonly v: 1;
  readonly workspaceId: string;
  /** Owner device that signed the ticket; its pinned key verifies the signature. */
  readonly issuerDeviceId: string;
  /** Runner the ticket may attach to. */
  readonly targetDeviceId: string;
  readonly purpose: AttachPurpose;
  /** tmux session name for `pty`, preview id for `preview`. */
  readonly name: string;
  /** Random, single use (replay cache key together with `issuerDeviceId`). */
  readonly nonce: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

const AttachTicketBodySchema = z
  .object({
    v: z.literal(1),
    workspaceId: z.string().min(1).max(256),
    issuerDeviceId: z.string().min(1).max(256),
    targetDeviceId: z.string().min(1).max(256),
    purpose: z.enum(["pty", "preview"]),
    name: z.string().min(1).max(256),
    nonce: z.string().min(16).max(64),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().nonnegative(),
  })
  .strict();

interface TicketCommon {
  /** base64url PKCS#8 Ed25519 private key of the issuing owner device. */
  readonly signPrivateKey: string;
  readonly workspaceId: string;
  readonly issuerDeviceId: string;
  readonly targetDeviceId: string;
  /** Defaults to 30 s; must be in (0, 60 s]. */
  readonly ttlMs?: number | undefined;
  readonly nowMs: number;
}

export type CreateAttachTicketInput =
  | (TicketCommon & { readonly purpose: "pty"; readonly sessionName: string })
  | (TicketCommon & { readonly purpose: "preview"; readonly previewId: string });

function signedPayload(body: AttachTicketBody): { domain: string; body: AttachTicketBody } {
  return { domain: ATTACH_TICKET_DOMAIN, body };
}

/**
 * Mints a compact ticket: `base64url(canonicalJson(body)) "." base64url(signature)`.
 * Throws `RangeError` for an out-of-range TTL or an empty name.
 */
export async function createAttachTicket(input: CreateAttachTicketInput): Promise<string> {
  const ttlMs = input.ttlMs ?? ATTACH_TICKET_DEFAULT_TTL_MS;
  if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > ATTACH_TICKET_MAX_TTL_MS) {
    throw new RangeError(
      `Attach ticket ttlMs must be an integer in (0, ${ATTACH_TICKET_MAX_TTL_MS}]`,
    );
  }
  const name = input.purpose === "pty" ? input.sessionName : input.previewId;
  const nonceBytes = new Uint8Array(NONCE_BYTES);
  globalThis.crypto.getRandomValues(nonceBytes);
  const body: AttachTicketBody = {
    v: 1,
    workspaceId: input.workspaceId,
    issuerDeviceId: input.issuerDeviceId,
    targetDeviceId: input.targetDeviceId,
    purpose: input.purpose,
    name,
    nonce: base64urlEncode(nonceBytes),
    issuedAt: input.nowMs,
    expiresAt: input.nowMs + ttlMs,
  };
  if (!AttachTicketBodySchema.safeParse(body).success) {
    throw new RangeError("Attach ticket fields are empty, too long or not integers");
  }
  const json = canonicalJson(body);
  const signature = await signCanonical(input.signPrivateKey, signedPayload(body));
  return `${base64urlEncode(new TextEncoder().encode(json))}.${signature}`;
}

/** Splits and decodes a ticket without checking anything. For routing and diagnostics only. */
export function parseAttachTicket(
  ticket: string,
): { readonly body: AttachTicketBody; readonly signature: string } | null {
  if (ticket.length === 0 || ticket.length > MAX_TICKET_CHARS) return null;
  const parts = ticket.split(".");
  if (parts.length !== 2) return null;
  const [encodedBody, signature] = parts as [string, string];
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(base64urlDecode(encodedBody));
    const parsed = AttachTicketBodySchema.safeParse(JSON.parse(json));
    if (!parsed.success) return null;
    const body: AttachTicketBody = parsed.data;
    // Reject any non-canonical encoding of the same body: one ticket, one byte string.
    if (canonicalJson(body) !== json) return null;
    base64urlDecode(signature);
    return { body, signature };
  } catch {
    return null;
  }
}

export type AttachTicketRejection =
  | "MALFORMED"
  | "NOT_OWNER"
  | "BAD_SIGNATURE"
  | "EXPIRED"
  | "TTL_TOO_LONG"
  | "TARGET_MISMATCH"
  | "PURPOSE_MISMATCH"
  | "REPLAY"
  | "NONCE_CACHE_FULL";

export interface ExpectedAttach {
  readonly workspaceId: string;
  /** This runner's own device id. */
  readonly targetDeviceId: string;
  readonly purpose: AttachPurpose;
  /** The session name or preview id being attached. */
  readonly name: string;
}

export interface VerifyAttachTicketInput {
  readonly ticket: string;
  /** Active owner keys (the runner's pinned owners). Non-owner or revoked entries are ignored. */
  readonly ownerPublicKeys: readonly ActionSignerKey[];
  readonly expected: ExpectedAttach;
  readonly seenNonces: NonceCache;
  readonly nowMs: number;
}

export type VerifyAttachTicketResult =
  | { readonly ok: true; readonly ticket: AttachTicketBody; readonly signer: ActionSignerKey }
  | { readonly ok: false; readonly reason: AttachTicketRejection };

/**
 * Runner-side check of an attach ticket. The nonce is consumed only when every
 * other check passed, so a rejected ticket never burns a legitimate one.
 */
export async function verifyAttachTicket(
  input: VerifyAttachTicketInput,
): Promise<VerifyAttachTicketResult> {
  const reject = (reason: AttachTicketRejection): VerifyAttachTicketResult => ({
    ok: false,
    reason,
  });
  const parsed = parseAttachTicket(input.ticket);
  if (parsed === null) return reject("MALFORMED");
  const { body, signature } = parsed;

  const signer = input.ownerPublicKeys.find(
    (key) =>
      key.deviceId === body.issuerDeviceId && key.role === "owner" && key.revokedAt === undefined,
  );
  if (signer === undefined) return reject("NOT_OWNER");
  if (!(await verifyCanonical(signer.signPublicKey, signedPayload(body), signature))) {
    return reject("BAD_SIGNATURE");
  }

  const { nowMs, expected } = input;
  if (body.expiresAt - body.issuedAt > ATTACH_TICKET_MAX_TTL_MS) return reject("TTL_TOO_LONG");
  if (body.expiresAt <= nowMs || body.issuedAt > nowMs + ATTACH_TICKET_CLOCK_SKEW_MS) {
    return reject("EXPIRED");
  }
  if (body.purpose !== expected.purpose) return reject("PURPOSE_MISMATCH");
  if (
    body.workspaceId !== expected.workspaceId ||
    body.targetDeviceId !== expected.targetDeviceId ||
    body.name !== expected.name
  ) {
    return reject("TARGET_MISMATCH");
  }

  const added = input.seenNonces.add(`${body.issuerDeviceId}:${body.nonce}`, nowMs);
  if (added === "duplicate") return reject("REPLAY");
  if (added === "full") return reject("NONCE_CACHE_FULL");
  return { ok: true, ticket: body, signer };
}
