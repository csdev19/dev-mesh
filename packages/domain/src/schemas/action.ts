import { z } from "zod";
import {
  ACTION_PARAM_NAME_PATTERN,
  MAX_ACTION_ARGS,
  MAX_ACTION_ARG_LENGTH,
  MAX_ACTION_PARAMS,
  MAX_ACTION_PARAM_PATTERN_LENGTH,
  MAX_ACTION_PARAM_VALUE_LENGTH,
  MAX_ACTION_PATH_LENGTH,
  MAX_ACTION_PRESETS,
  MAX_ACTION_TIMEOUT_MS,
  hasUnsafeTextChars,
  isRootPath,
  normalizeAbsolutePath,
  validateActionSpec,
  validateParamValue,
} from "./actionRules";
import { Base64UrlSchema, Sha256HexSchema } from "./device";

/**
 * Output budget of a finished run (architecture 03). The runner keeps the last
 * 16 KB of combined stdout/stderr, seals it with AES-256-GCM (16-byte tag) and
 * sends base64url text; 16 KB + tag encodes to ~21.9 K characters, so 24 KB of
 * base64 is the hard cap the control plane enforces.
 */
export const ACTION_OUTPUT_TAIL_MAX_BYTES = 16 * 1024;
export const ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS = 24 * 1024;
export const ACTION_OUTPUT_NONCE_MAX_BASE64_CHARS = 32;

/** Signed run freshness (ADR 0009): `|now - issuedAt|` must not exceed this. */
export const ACTION_RUN_FRESHNESS_MS = 60_000;
/** Longest validity window an issuer may sign (`expiresAt - issuedAt`). */
export const ACTION_RUN_MAX_VALIDITY_MS = 5 * 60_000;
/** Default validity window the trigger helper signs. */
export const ACTION_RUN_DEFAULT_VALIDITY_MS = 60_000;

/** Convex-assigned or client-assigned opaque id; never trusted for structure. */
const IdSchema = z.string().min(1).max(128);
/** Client-generated run id (signed before the row exists); unique per workspace. */
export const ActionRunIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
/** Anti-replay nonce: at least 16 random bytes as base64url (22 chars). */
export const ActionRunNonceSchema = z.string().regex(/^[A-Za-z0-9_-]{22,64}$/);
const EpochMsSchema = z.number().int().nonnegative();

/**
 * Display text that reaches terminals and UIs from an untrusted control plane:
 * no control, line-break or bidi characters (terminal escape and RLO injection).
 */
const SafeTextMessage = "must not contain control, line-break or bidirectional characters.";
const refineSafeText = (value: string): boolean => !hasUnsafeTextChars(value);

export const ActionParamNameSchema = z.string().regex(ACTION_PARAM_NAME_PATTERN);

/**
 * One regex-validated parameter. The pattern is applied as `^(?:pattern)$`;
 * values with control characters or over `maxLength` are refused before the
 * pattern runs, and a value starting with `-` is refused unless
 * `allowLeadingDash` is set (option-injection guard).
 */
export const ActionParamSchema = z.object({
  name: ActionParamNameSchema,
  pattern: z.string().min(1).max(MAX_ACTION_PARAM_PATTERN_LENGTH),
  required: z.boolean(),
  /** Needed when `required` is false. Validated like any supplied value. */
  defaultValue: z.string().max(MAX_ACTION_PARAM_VALUE_LENGTH).optional(),
  maxLength: z.number().int().positive().max(MAX_ACTION_PARAM_VALUE_LENGTH).optional(),
  allowLeadingDash: z.boolean().optional(),
});
export type ActionParam = z.infer<typeof ActionParamSchema>;

/** The only fields `versionHash` covers (ADR 0009): what the host must approve. */
const ActionSpecShape = {
  executable: z.string().min(1).max(256),
  argsTemplate: z.array(z.string().max(MAX_ACTION_ARG_LENGTH)).max(MAX_ACTION_ARGS),
  paramsSchema: z.array(ActionParamSchema).max(MAX_ACTION_PARAMS),
  cwd: z.string().min(1).max(MAX_ACTION_PATH_LENGTH),
  timeoutMs: z.number().int().positive().max(MAX_ACTION_TIMEOUT_MS),
};

const ActionSpecBaseSchema = z.object(ActionSpecShape);

function refineSpec(spec: z.infer<typeof ActionSpecBaseSchema>, ctx: z.RefinementCtx): void {
  for (const message of validateActionSpec(spec)) ctx.addIssue({ code: "custom", message });
}

/** The approved-by-the-host part of an action; its canonical hash is `versionHash`. */
export const ActionSpecSchema = ActionSpecBaseSchema.superRefine(refineSpec);
export type ActionSpec = z.infer<typeof ActionSpecSchema>;

/** A named set of parameter values: Tier 1, editable by owners without re-approval. */
export const ActionPresetSchema = z.object({
  name: z.string().trim().min(1).max(64).refine(refineSafeText, SafeTextMessage),
  params: z.record(ActionParamNameSchema, z.string().max(MAX_ACTION_PARAM_VALUE_LENGTH)),
});
export type ActionPreset = z.infer<typeof ActionPresetSchema>;

const ActionDefinitionBaseSchema = ActionSpecBaseSchema.extend({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  label: z.string().trim().min(1).max(80).refine(refineSafeText, SafeTextMessage),
  description: z.string().max(500).refine(refineSafeText, SafeTextMessage).optional(),
  projectTag: z.string().min(1).max(64).refine(refineSafeText, SafeTextMessage).optional(),
  /** Not covered by `versionHash`: changing a preset never needs approval. */
  presets: z.array(ActionPresetSchema).max(MAX_ACTION_PRESETS).default([]),
});

function refineDefinition(
  def: z.infer<typeof ActionDefinitionBaseSchema>,
  ctx: z.RefinementCtx,
): void {
  refineSpec(def, ctx);
  const byName = new Map(def.paramsSchema.map((param) => [param.name, param]));
  def.presets.forEach((preset, presetIndex) => {
    for (const [name, value] of Object.entries(preset.params)) {
      const param = byName.get(name);
      const issue =
        param === undefined
          ? `preset "${preset.name}" sets undeclared parameter "${name}".`
          : validateParamValue(param, value);
      if (issue !== null) {
        ctx.addIssue({ code: "custom", message: issue, path: ["presets", presetIndex] });
      }
    }
  });
}

/** An action as a host declares it (everything but who approved it). */
export const ActionDefinitionSchema = ActionDefinitionBaseSchema.superRefine(refineDefinition);
export type ActionDefinition = z.infer<typeof ActionDefinitionSchema>;
export type ActionDefinitionInput = z.input<typeof ActionDefinitionSchema>;

export const ActionApprovalStatusSchema = z.enum(["approved", "pending_approval", "rejected"]);
export type ActionApprovalStatus = z.infer<typeof ActionApprovalStatusSchema>;

/** An action row as the control plane returns it (mirrors the `actions` table). */
export const ActionRecordSchema = ActionDefinitionBaseSchema.extend({
  id: IdSchema,
  workspaceId: IdSchema,
  targetDeviceId: IdSchema,
  approvalStatus: ActionApprovalStatusSchema,
  versionHash: Sha256HexSchema,
  proposedByDeviceId: IdSchema,
  /** Ed25519 signature over {@link ActionProposalPayload}, for `trustOwners` hosts. */
  proposerSignature: Base64UrlSchema.optional(),
  /** `issuedAt` of the signed proposal; makes a replayed old proposal detectable. */
  proposedAt: EpochMsSchema.optional(),
  updatedAt: EpochMsSchema,
}).superRefine(refineDefinition);
export type ActionRecord = z.infer<typeof ActionRecordSchema>;

export const ActionRunStatusSchema = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "rejected",
  "timed_out",
]);
export type ActionRunStatus = z.infer<typeof ActionRunStatusSchema>;

/** Statuses a runner may report through `completeRun`. */
export const ActionRunFinalStatusSchema = z.enum(["succeeded", "failed", "rejected", "timed_out"]);
export type ActionRunFinalStatus = z.infer<typeof ActionRunFinalStatusSchema>;

/** Why a runner refused a signed run. Plaintext on purpose: it is not a secret. */
export const ACTION_RUN_REJECTION_REASONS = [
  "BAD_SIGNATURE",
  "NOT_OWNER",
  "STALE",
  "REPLAY",
  "REPLAY_CACHE_FULL",
  "VERSION_MISMATCH",
  "CWD_NOT_ALLOWED",
  "TARGET_MISMATCH",
  "NOT_APPROVED",
  "EXPIRED",
  "TOO_MANY_CONCURRENT",
  "INVALID_RUN",
  "INVALID_PARAMS",
] as const;
export const ActionRunRejectionReasonSchema = z.enum(ACTION_RUN_REJECTION_REASONS);
export type ActionRunRejectionReason = z.infer<typeof ActionRunRejectionReasonSchema>;

/** Canonical parameter map signed with a run. */
export const ActionRunParamsSchema = z.record(
  ActionParamNameSchema,
  z.string().max(MAX_ACTION_PARAM_VALUE_LENGTH),
);

/**
 * The run request exactly as it is stored and transported: every field except
 * `signature` is covered by the Ed25519 signature (`action-run/v1`).
 */
export const ActionRunRequestSchema = z.object({
  runId: ActionRunIdSchema,
  workspaceId: IdSchema,
  actionId: IdSchema,
  actionVersionHash: Sha256HexSchema,
  targetDeviceId: IdSchema,
  issuerDeviceId: IdSchema,
  params: ActionRunParamsSchema,
  cwd: z.string().min(1).max(MAX_ACTION_PATH_LENGTH),
  issuedAt: EpochMsSchema,
  nonce: ActionRunNonceSchema,
  expiresAt: EpochMsSchema,
  signature: Base64UrlSchema,
});
export type ActionRunRequest = z.infer<typeof ActionRunRequestSchema>;

/** A run row: the signed request plus the lifecycle the runner reports. */
export const ActionRunSchema = ActionRunRequestSchema.extend({
  id: IdSchema,
  status: ActionRunStatusSchema,
  exitCode: z.number().int().optional(),
  rejectionReason: ActionRunRejectionReasonSchema.optional(),
  /** base64url AES-256-GCM tail of stdout+stderr, at most 24 KB of base64. */
  outputCiphertext: Base64UrlSchema.max(ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS).optional(),
  outputNonce: Base64UrlSchema.max(ACTION_OUTPUT_NONCE_MAX_BASE64_CHARS).optional(),
  outputKeyVersion: z.number().int().positive().optional(),
  startedAt: EpochMsSchema.optional(),
  finishedAt: EpochMsSchema.optional(),
});
export type ActionRun = z.infer<typeof ActionRunSchema>;

export const DEFAULT_HOST_MAX_CONCURRENT_RUNS = 1;
export const MAX_HOST_CONCURRENT_RUNS = 16;

/**
 * Sovereign, host-local policy (`~/.dev-mesh/policy.json`, never written from
 * Convex). Every field fails closed: no trust, one run at a time, no cwd.
 */
export const HostPolicySchema = z.object({
  /** Tier 3: accept owner-signed remote edits of the definition without local approval. */
  trustOwners: z.boolean().default(false),
  maxConcurrentRuns: z
    .number()
    .int()
    .min(1)
    .max(MAX_HOST_CONCURRENT_RUNS)
    .default(DEFAULT_HOST_MAX_CONCURRENT_RUNS),
  /** Absolute directories; a run's cwd must equal or lie inside one. Root is refused. */
  allowedCwdPrefixes: z
    .array(
      z.string().superRefine((value, ctx) => {
        const normalized = normalizeAbsolutePath(value);
        if (normalized === null) {
          ctx.addIssue({ code: "custom", message: "Prefix must be a clean absolute path." });
        } else if (isRootPath(normalized)) {
          ctx.addIssue({ code: "custom", message: "A filesystem root is not a valid prefix." });
        }
      }),
    )
    .max(64)
    .default([]),
});
export type HostPolicy = z.infer<typeof HostPolicySchema>;
export const DEFAULT_HOST_POLICY: HostPolicy = {
  trustOwners: false,
  maxConcurrentRuns: DEFAULT_HOST_MAX_CONCURRENT_RUNS,
  allowedCwdPrefixes: [],
};
