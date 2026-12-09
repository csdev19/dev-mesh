import { base64urlEncode, signCanonical, verifyCanonical } from "@dev-mesh/crypto";
import type { IActionPort, TriggeredRun } from "@dev-mesh/domain/repositories";
import {
  ACTION_RUN_DEFAULT_VALIDITY_MS,
  ACTION_RUN_FRESHNESS_MS,
  ACTION_RUN_MAX_VALIDITY_MS,
  ActionRunRequestSchema,
  ActionSpecSchema,
  isCwdAllowed,
  normalizeAbsolutePath,
  validateActionSpec,
  ActionDefinitionSchema,
  type ActionApprovalStatus,
  type ActionDefinition,
  type ActionDefinitionInput,
  type ActionPreset,
  type ActionRunRejectionReason,
  type ActionRunRequest,
  type ActionSpec,
  type DeviceRole,
  type HostPolicy,
  type LocalCredentials,
} from "@dev-mesh/domain/schemas";
import {
  computeActionVersionHash,
  resolveActionArgv,
  type ResolvedActionCommand,
} from "./actionArgv";
import { authOf, fail, invalid, ok, requireOwner, type AppResult } from "./shared";

/** Domain separation: a run signature can never be replayed as a proposal or an envelope. */
export const ACTION_RUN_PURPOSE = "action-run/v1";
export const ACTION_PROPOSAL_PURPOSE = "action-proposal/v2";
/**
 * A signed proposal older than this is never applied automatically (`trustOwners`):
 * a replayed old signature must not become code on a host. A human can still
 * approve it interactively with `dev-mesh approve`, because they see the diff.
 */
export const ACTION_PROPOSAL_MAX_AGE_MS = 10 * 60_000;

/** Everything the issuer signs; `signature` is the only field left out. */
export type ActionRunPayload = Omit<ActionRunRequest, "signature">;

/**
 * The exact object that is canonicalised and signed: the run fields (named
 * explicitly, so stray properties never enter or leave the signature) under
 * the `action-run/v1` purpose.
 */
export interface ActionRunSigningBody extends ActionRunPayload {
  readonly purpose: typeof ACTION_RUN_PURPOSE;
}

export function actionRunSigningBody(payload: ActionRunPayload): ActionRunSigningBody {
  return {
    purpose: ACTION_RUN_PURPOSE,
    runId: payload.runId,
    workspaceId: payload.workspaceId,
    actionId: payload.actionId,
    actionVersionHash: payload.actionVersionHash,
    targetDeviceId: payload.targetDeviceId,
    issuerDeviceId: payload.issuerDeviceId,
    params: payload.params,
    cwd: payload.cwd,
    issuedAt: payload.issuedAt,
    nonce: payload.nonce,
    expiresAt: payload.expiresAt,
  };
}

function windowProblem(payload: Pick<ActionRunPayload, "issuedAt" | "expiresAt">): string | null {
  if (payload.expiresAt <= payload.issuedAt) return "expiresAt must be after issuedAt.";
  if (payload.expiresAt - payload.issuedAt > ACTION_RUN_MAX_VALIDITY_MS) {
    return "The validity window is longer than the allowed maximum.";
  }
  return null;
}

/**
 * Ed25519-signs a run request (`action-run/v1`). The payload is validated first
 * (shapes, id/nonce entropy floor, validity window), so an unusable request is
 * never signed.
 */
export async function signActionRunRequest(
  signPrivKey: string,
  payload: ActionRunPayload,
): Promise<AppResult<ActionRunRequest>> {
  const parsed = ActionRunRequestSchema.omit({ signature: true }).safeParse(payload);
  if (!parsed.success) return invalid(`Invalid run request: ${parsed.error.message}`);
  const problem = windowProblem(parsed.data);
  if (problem !== null) return invalid(problem);
  try {
    const signature = await signCanonical(signPrivKey, actionRunSigningBody(parsed.data));
    return ok({ ...parsed.data, signature });
  } catch {
    return invalid("The signing key is unusable.");
  }
}

/** True when `run.signature` covers every other field under `publicKey`. */
export function verifyActionRunSignature(
  run: ActionRunRequest,
  publicKey: string,
): Promise<boolean> {
  const { signature, ...payload } = run;
  return verifyCanonical(publicKey, actionRunSigningBody(payload), signature);
}

/** A device whose key the runner may accept; built from locally pinned, SAS-verified peers. */
export interface ActionSignerKey {
  readonly deviceId: string;
  readonly signPublicKey: string;
  readonly role: DeviceRole;
  readonly revokedAt?: number | undefined;
}

function findOwnerKey(
  keys: readonly ActionSignerKey[],
  deviceId: string,
): ActionSignerKey | undefined {
  const key = keys.find((candidate) => candidate.deviceId === deviceId);
  // Defence in depth: the caller should only pass active owners, but a revoked
  // device, a `guest` or a `runner` key slipping into the list must still fail.
  return key !== undefined && key.role === "owner" && key.revokedAt === undefined ? key : undefined;
}

/** Bounded replay memory. A pure structure the caller owns; time is passed in. */
export interface NonceCache {
  has(nonce: string, nowMs: number): boolean;
  /** `full` means every slot holds a live nonce: the caller must fail closed. */
  add(nonce: string, nowMs: number): "added" | "duplicate" | "full";
}

export interface NonceCacheOptions {
  /** Default 10 000 live nonces. */
  readonly maxEntries?: number;
  /** Default 10 minutes; must exceed twice the freshness window. */
  readonly ttlMs?: number;
}

export const DEFAULT_NONCE_CACHE_ENTRIES = 10_000;
export const DEFAULT_NONCE_CACHE_TTL_MS = 10 * 60_000;

/**
 * Insertion-ordered TTL cache. Expired entries are dropped first; when the
 * cache is still full of live nonces it refuses new ones rather than evicting
 * a nonce that is still replayable inside the freshness window.
 */
export function createNonceCache(options: NonceCacheOptions = {}): NonceCache {
  const maxEntries = options.maxEntries ?? DEFAULT_NONCE_CACHE_ENTRIES;
  const ttlMs = options.ttlMs ?? DEFAULT_NONCE_CACHE_TTL_MS;
  const entries = new Map<string, number>();

  function prune(nowMs: number): void {
    for (const [nonce, expiresAt] of entries) {
      if (expiresAt > nowMs) break;
      entries.delete(nonce);
    }
  }

  function has(nonce: string, nowMs: number): boolean {
    const expiresAt = entries.get(nonce);
    return expiresAt !== undefined && expiresAt > nowMs;
  }

  return {
    has,
    add(nonce, nowMs) {
      prune(nowMs);
      if (has(nonce, nowMs)) return "duplicate";
      if (entries.size >= maxEntries) return "full";
      entries.delete(nonce);
      entries.set(nonce, nowMs + ttlMs);
      return "added";
    },
  };
}

/** The runner's own, host-approved copy of an action (`~/.dev-mesh/actions.json`). */
export interface LocalApprovedAction {
  readonly actionId: string;
  readonly approvalStatus: ActionApprovalStatus;
  readonly definition: ActionSpec;
}

export interface VerifyActionRunInput {
  /** The row as read from the control plane; untrusted until verified. */
  readonly run: unknown;
  readonly localApprovedAction: LocalApprovedAction | null;
  /** Pinned owner devices. Only these may issue runs. */
  readonly ownerPublicKeys: readonly ActionSignerKey[];
  readonly seenNonces: NonceCache;
  readonly nowMs: number;
  /** This runner's own workspace and device id (from local credentials). */
  readonly workspaceId: string;
  readonly runnerDeviceId: string;
  readonly policy: HostPolicy;
  /** Runs currently executing on this host. */
  readonly activeRuns: number;
  /** Refuse runs issued before this instant, e.g. daemon start (the nonce cache is not persisted). */
  readonly minIssuedAtMs?: number | undefined;
}

export type VerifyActionRunResult =
  | {
      readonly ok: true;
      readonly run: ActionRunRequest;
      /** Built from the LOCAL definition; the runner executes this, never anything from the row. */
      readonly command: ResolvedActionCommand;
      readonly versionHash: string;
    }
  | {
      readonly ok: false;
      readonly reason: ActionRunRejectionReason;
      readonly message: string;
      /** Only `TOO_MANY_CONCURRENT`: the run was not consumed and may be retried before it expires. */
      readonly retryable: boolean;
    };

function reject(reason: ActionRunRejectionReason, message: string): VerifyActionRunResult {
  return { ok: false, reason, message, retryable: reason === "TOO_MANY_CONCURRENT" };
}

/**
 * The runner's sovereign gate. A run is executable only if all of this holds:
 *
 * 1. it parses and its validity window is sane (`INVALID_RUN`);
 * 2. it is for this workspace and this device (`TARGET_MISMATCH`);
 * 3. the signer is a pinned, non-revoked `owner` (`NOT_OWNER`);
 * 4. the Ed25519 signature covers every field (`BAD_SIGNATURE`);
 * 5. a locally approved action with that id exists (`NOT_APPROVED`) whose
 *    recomputed hash equals `actionVersionHash` (`VERSION_MISMATCH`);
 * 6. `|now - issuedAt| <= 60 s` (`STALE`) and `now < expiresAt` (`EXPIRED`);
 * 7. the nonce is unseen (`REPLAY`);
 * 8. the cwd equals the approved cwd and lies inside the allowed prefixes
 *    (`CWD_NOT_ALLOWED`);
 * 9. the signed params satisfy the LOCAL definition (`INVALID_PARAMS`);
 * 10. fewer than `maxConcurrentRuns` are active (`TOO_MANY_CONCURRENT`).
 *
 * The nonce is recorded only when every check passed, in the same synchronous
 * section as the replay test, so concurrent calls cannot both accept it and
 * junk runs cannot flush real nonces out of the cache.
 */
export async function verifyActionRunOnRunner(
  input: VerifyActionRunInput,
): Promise<VerifyActionRunResult> {
  const parsed = ActionRunRequestSchema.safeParse(input.run);
  if (!parsed.success) return reject("INVALID_RUN", "The run request is malformed.");
  const run = parsed.data;
  if (windowProblem(run) !== null)
    return reject("INVALID_RUN", "The run validity window is invalid.");

  if (run.workspaceId !== input.workspaceId || run.targetDeviceId !== input.runnerDeviceId) {
    return reject("TARGET_MISMATCH", "The run is addressed to another workspace or device.");
  }

  const signer = findOwnerKey(input.ownerPublicKeys, run.issuerDeviceId);
  if (signer === undefined) return reject("NOT_OWNER", "The issuer is not a trusted owner device.");
  if (!(await verifyActionRunSignature(run, signer.signPublicKey))) {
    return reject("BAD_SIGNATURE", "The run signature is invalid.");
  }

  const local = input.localApprovedAction;
  if (local === null || local.actionId !== run.actionId || local.approvalStatus !== "approved") {
    return reject("NOT_APPROVED", "The action is not approved on this host.");
  }
  const spec = ActionSpecSchema.safeParse(local.definition);
  if (!spec.success) return reject("NOT_APPROVED", "The local action definition is invalid.");
  const versionHash = await computeActionVersionHash(spec.data);
  if (versionHash !== run.actionVersionHash) {
    return reject("VERSION_MISMATCH", "The run targets a different version of the action.");
  }

  // Everything below is synchronous: no await between the replay test and `add`.
  const { nowMs, policy } = input;
  if (
    Math.abs(nowMs - run.issuedAt) > ACTION_RUN_FRESHNESS_MS ||
    (input.minIssuedAtMs !== undefined && run.issuedAt < input.minIssuedAtMs)
  ) {
    return reject("STALE", "The run was issued outside the freshness window.");
  }
  if (nowMs >= run.expiresAt) return reject("EXPIRED", "The run has expired.");
  if (input.seenNonces.has(run.nonce, nowMs))
    return reject("REPLAY", "The nonce was already used.");

  const runCwd = normalizeAbsolutePath(run.cwd);
  if (
    runCwd === null ||
    runCwd !== normalizeAbsolutePath(spec.data.cwd) ||
    !isCwdAllowed(runCwd, policy.allowedCwdPrefixes)
  ) {
    return reject("CWD_NOT_ALLOWED", "The working directory is not allowed on this host.");
  }

  const command = resolveActionArgv(spec.data, run.params);
  if (command.error) return reject("INVALID_PARAMS", command.error.message);

  if (input.activeRuns >= policy.maxConcurrentRuns) {
    return reject("TOO_MANY_CONCURRENT", "This host is already running its maximum of runs.");
  }
  const added = input.seenNonces.add(run.nonce, nowMs);
  if (added === "duplicate") return reject("REPLAY", "The nonce was already used.");
  if (added === "full") return reject("REPLAY_CACHE_FULL", "The replay cache is full.");

  return { ok: true, run, command: command.data, versionHash };
}

// ---------------------------------------------------------------------------
// Issuing runs

function randomId(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return base64urlEncode(bytes);
}

export interface CreateSignedActionRunInput {
  /** Must hold the `owner` role; `guest` and `runner` are refused locally and by the control plane. */
  readonly credentials: LocalCredentials;
  readonly actionId: string;
  readonly targetDeviceId: string;
  /** The definition as the control plane lists it; the host re-verifies against its own copy. */
  readonly definition: ActionSpec;
  readonly params: Readonly<Record<string, string>>;
  readonly nowMs: number;
  /** Defaults to 60 s, at most 5 minutes. */
  readonly validityMs?: number | undefined;
}

/**
 * Resolves and validates the parameters (so a bad value never leaves the
 * device), fills defaults, and signs the run. The signed `params` hold the
 * effective value of every declared parameter.
 */
export async function createSignedActionRun(
  input: CreateSignedActionRunInput,
): Promise<AppResult<ActionRunRequest>> {
  const owner = requireOwner(input.credentials);
  if (owner.error) return fail(owner.error);
  const problems = validateActionSpec(input.definition);
  if (problems.length > 0) return invalid(`Invalid action definition: ${problems.join(" ")}`);
  const command = resolveActionArgv(input.definition, input.params);
  if (command.error) return fail(command.error);
  const validityMs = input.validityMs ?? ACTION_RUN_DEFAULT_VALIDITY_MS;
  return signActionRunRequest(input.credentials.signPrivateKey, {
    runId: randomId(16),
    workspaceId: input.credentials.workspaceId,
    actionId: input.actionId,
    actionVersionHash: await computeActionVersionHash(input.definition),
    targetDeviceId: input.targetDeviceId,
    issuerDeviceId: input.credentials.deviceId,
    params: command.data.params,
    cwd: command.data.cwd,
    issuedAt: input.nowMs,
    nonce: randomId(16),
    expiresAt: input.nowMs + validityMs,
  });
}

export interface TriggerActionRunDeps {
  readonly actions: IActionPort;
  readonly now?: () => number;
}

export type TriggerActionRunInput = Omit<CreateSignedActionRunInput, "nowMs">;

/** Signs a run and queues it on the control plane. */
export async function triggerActionRun(
  deps: TriggerActionRunDeps,
  input: TriggerActionRunInput,
): Promise<AppResult<TriggeredRun>> {
  const signed = await createSignedActionRun({ ...input, nowMs: (deps.now ?? Date.now)() });
  if (signed.error) return fail(signed.error);
  const queued = await deps.actions.triggerRun(await authOf(input.credentials), signed.data);
  return queued.error ? fail(queued.error) : ok(queued.data);
}

// ---------------------------------------------------------------------------
// Remote edits (Tier 2 and Tier 3)

export interface ActionProposalPayload {
  readonly workspaceId: string;
  readonly actionId: string;
  readonly targetDeviceId: string;
  readonly proposerDeviceId: string;
  /** Covers executable, args, params schema, cwd and timeout through the hash. */
  readonly versionHash: string;
  readonly issuedAt: number;
  /**
   * The fields the host writes into `actions.json` besides the hashed spec.
   * Signed, so Convex cannot bind an owner-signed hash to another slug, label
   * or preset set (the local entry is keyed by the SIGNED slug).
   */
  readonly slug: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly projectTag?: string | undefined;
  readonly presets: readonly ActionPreset[];
}

/** The signed, host-written non-spec fields of a definition. */
export function proposalFieldsOf(
  definition: Pick<ActionDefinition, "slug" | "label" | "description" | "projectTag" | "presets">,
): Pick<ActionProposalPayload, "slug" | "label" | "description" | "projectTag" | "presets"> {
  return {
    slug: definition.slug,
    label: definition.label,
    description: definition.description,
    projectTag: definition.projectTag,
    presets: definition.presets,
  };
}

function proposalSigningBody(payload: ActionProposalPayload) {
  return {
    purpose: ACTION_PROPOSAL_PURPOSE,
    workspaceId: payload.workspaceId,
    actionId: payload.actionId,
    targetDeviceId: payload.targetDeviceId,
    proposerDeviceId: payload.proposerDeviceId,
    versionHash: payload.versionHash,
    issuedAt: payload.issuedAt,
    slug: payload.slug,
    label: payload.label,
    description: payload.description ?? null,
    projectTag: payload.projectTag ?? null,
    presets: payload.presets.map((preset) => ({ name: preset.name, params: { ...preset.params } })),
  };
}

/**
 * True when a proposal issued at `proposedAt` must be refused as a rollback:
 * the host already applied, approved or published something at or after that
 * instant for the same action (`highWaterMs`).
 */
export function isProposalRollback(proposedAt: number, highWaterMs: number): boolean {
  return proposedAt <= highWaterMs;
}

/** Owner side of Tier 3: signs the hash and stored fields of an edited definition (`action-proposal/v2`). */
export async function signActionProposal(
  signPrivKey: string,
  payload: ActionProposalPayload,
): Promise<AppResult<string>> {
  try {
    return ok(await signCanonical(signPrivKey, proposalSigningBody(payload)));
  } catch {
    return invalid("The signing key is unusable.");
  }
}

export type ActionProposalPendingReason =
  | "TRUST_OWNERS_DISABLED"
  | "MISSING_SIGNATURE"
  | "BAD_SIGNATURE"
  | "NOT_OWNER"
  | "TARGET_MISMATCH"
  | "STALE_PROPOSAL"
  | "CWD_NOT_ALLOWED";

export type ActionProposalDecision =
  /** The hash did not change (preset or label edit): nothing to approve. */
  | { readonly decision: "unchanged"; readonly versionHash: string }
  /** `trustOwners` is on and an owner signed exactly this hash: treat as `approved`. */
  | {
      readonly decision: "approve";
      readonly versionHash: string;
      /** What was verified and signed; the host writes THIS, under `definition.slug`. */
      readonly definition: ActionDefinition;
    }
  /** The human must run `dev-mesh approve`. */
  | {
      readonly decision: "pending_approval";
      readonly reason: ActionProposalPendingReason;
      readonly versionHash: string;
    }
  /** The row is corrupt or tampered with; never show it as approvable. */
  | { readonly decision: "reject"; readonly reason: "INVALID_DEFINITION" | "HASH_MISMATCH" };

export interface VerifyActionProposalInput {
  readonly proposal: {
    readonly workspaceId: string;
    readonly actionId: string;
    readonly targetDeviceId: string;
    readonly proposerDeviceId: string;
    readonly definition: ActionDefinitionInput;
    /** What the control plane claims; recomputed here, never trusted. */
    readonly versionHash: string;
    readonly proposerSignature?: string | undefined;
    readonly proposedAt?: number | undefined;
  };
  /** The host's currently approved copy, if any, and the newest proposal time it applied. */
  readonly localApprovedAction:
    | (LocalApprovedAction & { readonly lastProposalIssuedAt?: number })
    | null;
  readonly ownerPublicKeys: readonly ActionSignerKey[];
  readonly policy: HostPolicy;
  readonly workspaceId: string;
  readonly runnerDeviceId: string;
  readonly nowMs: number;
  /**
   * Persistent per-action (and per host) high-water mark: the newest
   * `proposedAt` this host ever applied, approved or published. A proposal at
   * or below it is a rollback and is never applied automatically.
   */
  readonly highWaterMs?: number | undefined;
}

/**
 * Host-side decision for an action edit that arrived from Convex.
 *
 * - Same hash as the approved copy: `unchanged` (parameter presets never need approval).
 * - A different hash defaults to `pending_approval` (Tier 2).
 * - It becomes `approve` only when `policy.trustOwners` is on AND an `owner`
 *   signed this exact hash AND the slug, label and presets the host will write
 *   (`action-proposal/v2`) for this host, newer than the persistent high-water
 *   mark (no rollback to an older signed edit), at most
 *   {@link ACTION_PROPOSAL_MAX_AGE_MS} old, with a cwd inside the allowed
 *   prefixes. Convex alone can never produce `approve`.
 */
export async function verifyActionProposal(
  input: VerifyActionProposalInput,
): Promise<ActionProposalDecision> {
  const { proposal, policy, nowMs } = input;
  const full = ActionDefinitionSchema.safeParse(proposal.definition);
  if (!full.success) return { decision: "reject", reason: "INVALID_DEFINITION" };
  const spec = ActionSpecSchema.safeParse(full.data);
  if (!spec.success) return { decision: "reject", reason: "INVALID_DEFINITION" };
  const versionHash = await computeActionVersionHash(spec.data);
  if (versionHash !== proposal.versionHash) return { decision: "reject", reason: "HASH_MISMATCH" };

  const local = input.localApprovedAction;
  if (local !== null && local.actionId === proposal.actionId) {
    const localSpec = ActionSpecSchema.safeParse(local.definition);
    if (localSpec.success && (await computeActionVersionHash(localSpec.data)) === versionHash) {
      return { decision: "unchanged", versionHash };
    }
  }

  const pending = (reason: ActionProposalPendingReason): ActionProposalDecision => ({
    decision: "pending_approval",
    reason,
    versionHash,
  });
  if (!policy.trustOwners) return pending("TRUST_OWNERS_DISABLED");
  if (proposal.proposerSignature === undefined || proposal.proposedAt === undefined) {
    return pending("MISSING_SIGNATURE");
  }
  if (
    proposal.workspaceId !== input.workspaceId ||
    proposal.targetDeviceId !== input.runnerDeviceId
  ) {
    return pending("TARGET_MISMATCH");
  }
  const signer = findOwnerKey(input.ownerPublicKeys, proposal.proposerDeviceId);
  if (signer === undefined) return pending("NOT_OWNER");
  const valid = await verifyCanonical(
    signer.signPublicKey,
    proposalSigningBody({
      workspaceId: proposal.workspaceId,
      actionId: proposal.actionId,
      targetDeviceId: proposal.targetDeviceId,
      proposerDeviceId: proposal.proposerDeviceId,
      versionHash,
      issuedAt: proposal.proposedAt,
      ...proposalFieldsOf(full.data),
    }),
    proposal.proposerSignature,
  );
  if (!valid) return pending("BAD_SIGNATURE");
  const lastApplied = Math.max(local?.lastProposalIssuedAt ?? 0, input.highWaterMs ?? 0);
  if (
    isProposalRollback(proposal.proposedAt, lastApplied) ||
    proposal.proposedAt > nowMs + ACTION_RUN_FRESHNESS_MS ||
    nowMs - proposal.proposedAt > ACTION_PROPOSAL_MAX_AGE_MS
  ) {
    return pending("STALE_PROPOSAL");
  }
  if (!isCwdAllowed(spec.data.cwd, policy.allowedCwdPrefixes)) return pending("CWD_NOT_ALLOWED");
  return { decision: "approve", versionHash, definition: full.data };
}
