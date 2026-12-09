import { computeActionVersionHash } from "@dev-mesh/application";
import {
  ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS,
  ACTION_OUTPUT_NONCE_MAX_BASE64_CHARS,
  ACTION_RUN_FRESHNESS_MS,
  ACTION_RUN_MAX_VALIDITY_MS,
  ActionDefinitionSchema,
  ActionRunRejectionReasonSchema,
  ActionRunRequestSchema,
  type ActionDefinition,
  type ActionRunRequest,
  type ActionRunStatus,
} from "@dev-mesh/domain/schemas";
import { MeshFailure } from "./errors";
import { requireSha256Hex } from "./validation";

/**
 * Pure rules of the remote-action control plane (ADR 0009). The runner host
 * stays the authority and re-verifies everything; these checks keep malformed,
 * stale or forged data out of the database (defence in depth).
 */

/** Newest-first page size for run listings: default and hard cap. */
export const DEFAULT_RUN_PAGE = 20;
export const MAX_RUN_PAGE = 50;
/** Catalog and queue bounds so a compromised owner token cannot grow a table without limit. */
export const MAX_ACTIONS_PER_TARGET = 100;
export const MAX_ACTIONS_LISTED = 500;
export const MAX_QUEUED_RUNS_PER_TARGET = 100;
export const MAX_QUEUED_RUNS_LISTED = 50;

export function resolveRunPageSize(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_RUN_PAGE;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new MeshFailure("INVALID_ARGUMENT", "limit must be a positive integer.");
  }
  return Math.min(limit, MAX_RUN_PAGE);
}

function describeIssues(issues: readonly { message: string }[]): string {
  return issues
    .slice(0, 3)
    .map((issue) => issue.message)
    .join(" ");
}

/** Parses a definition with the shared domain rules (argv safety, regex shape, limits). */
export function parseActionDefinition(input: unknown): ActionDefinition {
  const parsed = ActionDefinitionSchema.safeParse(input);
  if (!parsed.success) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `Invalid action definition: ${describeIssues(parsed.error.issues)}`,
    );
  }
  return parsed.data;
}

/**
 * The claimed `versionHash` must be the canonical hash of the definition: the
 * control plane never stores a hash it did not recompute.
 */
export async function requireMatchingVersionHash(
  definition: ActionDefinition,
  claimed: string,
): Promise<string> {
  requireSha256Hex(claimed, "versionHash");
  const recomputed = await computeActionVersionHash(definition);
  if (recomputed !== claimed) {
    throw new MeshFailure("INVALID_ARGUMENT", "versionHash does not match the definition.");
  }
  return recomputed;
}

/** Parses the full signed run request; shapes, id/nonce entropy floors and bounds. */
export function parseRunRequest(input: unknown): ActionRunRequest {
  const parsed = ActionRunRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `Invalid run request: ${describeIssues(parsed.error.issues)}`,
    );
  }
  return parsed.data;
}

/** Freshness (`|now - issuedAt| <= 60 s`) and validity window (<= 5 min, still in the future). */
export function requireRunWindow(
  run: Pick<ActionRunRequest, "issuedAt" | "expiresAt">,
  now: number,
): void {
  if (run.expiresAt <= run.issuedAt) {
    throw new MeshFailure("INVALID_ARGUMENT", "expiresAt must be after issuedAt.");
  }
  if (run.expiresAt - run.issuedAt > ACTION_RUN_MAX_VALIDITY_MS) {
    throw new MeshFailure("INVALID_ARGUMENT", "The run validity window exceeds 5 minutes.");
  }
  if (Math.abs(now - run.issuedAt) > ACTION_RUN_FRESHNESS_MS) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      "The run was issued outside the 60 s freshness window.",
    );
  }
  if (run.expiresAt <= now) {
    throw new MeshFailure("INVALID_ARGUMENT", "The run has already expired.");
  }
}

export type FinalRunStatus = "succeeded" | "failed" | "rejected" | "timed_out";

/**
 * `queued -> running -> final`, never backwards. A runner that refuses a run
 * before spawning anything may report `rejected` straight from `queued`;
 * every other final status requires a prior claim.
 */
export function canTransition(from: ActionRunStatus, to: ActionRunStatus): boolean {
  if (from === "queued") return to === "running" || to === "rejected";
  if (from === "running") {
    return to === "succeeded" || to === "failed" || to === "rejected" || to === "timed_out";
  }
  return false;
}

export interface CompletionInput {
  status: FinalRunStatus;
  exitCode?: number | undefined;
  rejectionReason?: string | undefined;
  outputCiphertext?: string | undefined;
  outputNonce?: string | undefined;
  outputKeyVersion?: number | undefined;
  finishedAt: number;
}

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** Validates what a runner reports; output stays ciphertext-only and bounded. */
export function validateCompletion(
  input: CompletionInput,
  now: number,
  workspaceKeyVersion: number,
): void {
  if (input.status === "rejected") {
    if (!ActionRunRejectionReasonSchema.safeParse(input.rejectionReason).success) {
      throw new MeshFailure(
        "INVALID_ARGUMENT",
        "A valid rejectionReason is required when rejected.",
      );
    }
  } else if (input.rejectionReason !== undefined) {
    throw new MeshFailure("INVALID_ARGUMENT", "rejectionReason is only valid when rejected.");
  }
  if (input.exitCode !== undefined && !Number.isSafeInteger(input.exitCode)) {
    throw new MeshFailure("INVALID_ARGUMENT", "exitCode must be an integer.");
  }
  if (
    !Number.isSafeInteger(input.finishedAt) ||
    input.finishedAt < 0 ||
    input.finishedAt > now + ACTION_RUN_FRESHNESS_MS
  ) {
    throw new MeshFailure("INVALID_ARGUMENT", "finishedAt is invalid.");
  }

  const { outputCiphertext, outputNonce, outputKeyVersion } = input;
  const present = [outputCiphertext, outputNonce, outputKeyVersion].filter(
    (field) => field !== undefined,
  ).length;
  if (present === 0) return;
  if (present !== 3) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      "outputCiphertext, outputNonce and outputKeyVersion must be sent together.",
    );
  }
  if (
    outputCiphertext === undefined ||
    outputCiphertext.length === 0 ||
    outputCiphertext.length > ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS ||
    !BASE64URL.test(outputCiphertext)
  ) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `outputCiphertext must be base64url of at most ${ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS} characters.`,
    );
  }
  if (
    outputNonce === undefined ||
    outputNonce.length === 0 ||
    outputNonce.length > ACTION_OUTPUT_NONCE_MAX_BASE64_CHARS ||
    !BASE64URL.test(outputNonce)
  ) {
    throw new MeshFailure("INVALID_ARGUMENT", "outputNonce must be a short base64url string.");
  }
  if (
    outputKeyVersion === undefined ||
    !Number.isSafeInteger(outputKeyVersion) ||
    outputKeyVersion < 1 ||
    outputKeyVersion > workspaceKeyVersion
  ) {
    throw new MeshFailure("INVALID_ARGUMENT", "outputKeyVersion is invalid.");
  }
}
