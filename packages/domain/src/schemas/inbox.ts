import { z } from "zod";
import { Base64UrlSchema } from "./device";

/** Artifact classes the Mesh Inbox understands (ADR 0008). Plaintext metadata. */
export const InboxKindSchema = z.enum([
  "url",
  "localhost_url",
  "command",
  "code",
  "json",
  "diff",
  "error",
  "note",
]);
export type InboxKind = z.infer<typeof InboxKindSchema>;

/** Largest accepted plaintext payload (UTF-8 bytes of the serialized JSON). */
export const MAX_INBOX_PAYLOAD_BYTES = 90_000;

/**
 * The decrypted body of an inbox item. Everything except the `kind` lives
 * inside the ciphertext: the control plane never sees text, repo, branch,
 * cwd, host or title.
 */
export const InboxPayloadSchema = z.object({
  text: z.string().min(1),
  repo: z.string().min(1).optional(),
  branch: z.string().min(1).optional(),
  cwd: z.string().min(1).optional(),
  sourceHost: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
});
export type InboxPayload = z.infer<typeof InboxPayloadSchema>;

/** An inbox row as the control plane stores and returns it (still encrypted). */
export const InboxItemRecordSchema = z.object({
  id: z.string().min(1),
  ciphertext: Base64UrlSchema,
  nonce: Base64UrlSchema,
  keyVersion: z.number().int().positive(),
  kind: InboxKindSchema,
  sourceDeviceId: z.string().min(1).optional(),
  pinned: z.boolean(),
  createdAt: z.number(),
  expiresAt: z.number().optional(),
});
export type InboxItemRecord = z.infer<typeof InboxItemRecordSchema>;

const PercentSchema = z.number().min(0).max(100);

/** Throttled host telemetry reported by a device (`devices.updateTelemetry`). */
export const TelemetrySnapshotSchema = z.object({
  cpuPct: PercentSchema,
  memPct: PercentSchema,
  gpu: z.object({ available: z.boolean(), utilPct: PercentSchema.optional() }).optional(),
  tailscaleHost: z.string().min(1).optional(),
  activeRuns: z.number().int().nonnegative(),
});
export type TelemetrySnapshot = z.infer<typeof TelemetrySnapshotSchema>;
