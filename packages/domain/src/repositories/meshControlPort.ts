import type { MeshError } from "../errors/meshErrors";
import type {
  ActionApprovalStatus,
  ActionDefinition,
  ActionRecord,
  ActionRun,
  ActionRunFinalStatus,
  ActionRunRejectionReason,
  ActionRunRequest,
  ActionRunStatus,
} from "../schemas/action";
import type { CreateDeviceInput, Device, DeviceRole, LocalCredentials } from "../schemas/device";
import type { InboxItemRecord, InboxKind, TelemetrySnapshot } from "../schemas/inbox";
import type { PairingStatus, PendingDevice } from "../schemas/pairing";
import type { Result } from "../types/result";

/**
 * Pure ports of the Dev Mesh control plane. Adapters live in outer layers
 * (Convex client, filesystem); use cases depend only on these interfaces.
 * Every operation reports failure through `Result<T, MeshError>`.
 */

export type MeshResult<T> = Promise<Result<T, MeshError>>;

/** Authentication of an already-paired device: `SHA-256(deviceToken)` as hex. */
export interface DeviceAuth {
  readonly workspaceId: string;
  readonly tokenHash: string;
}

export interface WorkspaceRecord {
  readonly id: string;
  readonly workspaceHash: string;
  readonly name: string;
  readonly keyVersion: number;
  readonly createdAt: number;
}

export interface CreateWorkspaceInput {
  readonly workspaceHash: string;
  readonly name: string;
  /** The bootstrap `owner` device. */
  readonly device: CreateDeviceInput;
  readonly tokenHash: string;
}

export interface CreateWorkspaceOutput {
  readonly workspace: WorkspaceRecord;
  readonly device: Device;
}

/** A sealed `workspaceKey` addressed to one device, used by key rotation. */
export interface SealedKeyForDevice {
  readonly deviceId: string;
  readonly encryptedWorkspaceKey: string;
}

/** Workspace and device administration (`workspaces.*`, `devices.*`). */
export interface IWorkspaceStore {
  createWorkspace(input: CreateWorkspaceInput): MeshResult<CreateWorkspaceOutput>;
  getWorkspace(auth: DeviceAuth): MeshResult<WorkspaceRecord>;
  listDevices(auth: DeviceAuth): MeshResult<Device[]>;
  /** Owner-only. Sets `revokedAt`; the revoked token is rejected immediately. */
  revokeDevice(auth: DeviceAuth, deviceId: string): MeshResult<void>;
  /** Owner-only. Bumps `keyVersion` and stores the re-sealed key for each device. */
  rotateWorkspaceKey(
    auth: DeviceAuth,
    sealedKeys: readonly SealedKeyForDevice[],
  ): MeshResult<{ keyVersion: number }>;
}

export interface OpenPairingInput {
  /** `SHA-256(code)` as hex; the raw code is never sent. */
  readonly codeHash: string;
}

export interface OpenedPairing {
  readonly sessionId: string;
  readonly expiresAt: number;
}

export interface SubmitPairingRequestInput {
  readonly codeHash: string;
  readonly device: PendingDevice;
}

export interface ApprovePairingInput {
  readonly sessionId: string;
  readonly assignedRole: DeviceRole;
  /**
   * Signed envelope holding the workspace key and device token sealed to the
   * pending device's `exchangePublicKey`; opaque to the control plane.
   */
  readonly encryptedWorkspaceKey: string;
  /** `SHA-256` of the freshly issued device token; the token itself is sealed away. */
  readonly issuedTokenHash: string;
}

/** The owner device a pairing session belongs to, as the control plane reports it. */
export interface PairingOwnerIdentity {
  readonly deviceId: string;
  readonly name: string;
  /** Ed25519 public key. Untrusted until the humans compare the SAS that covers it. */
  readonly signPublicKey: string;
}

export interface SubmittedPairingRequest {
  readonly sessionId: string;
  /** Taken server-side from the owner device row that opened the session. */
  readonly owner: PairingOwnerIdentity;
}

/** What the joining device sees while polling its own session. */
export interface PairingSessionView {
  readonly sessionId: string;
  readonly status: PairingStatus;
  readonly assignedRole?: DeviceRole;
  readonly encryptedWorkspaceKey?: string;
  readonly workspaceId?: string;
  readonly deviceId?: string;
}

/** Zero-account pairing handshake (`pairingSessions.*`). */
export interface IPairingPort {
  /** Owner-only. Opens a 5-minute window. */
  open(auth: DeviceAuth, input: OpenPairingInput): MeshResult<OpenedPairing>;
  /**
   * Unauthenticated and rate-limited. Fails with `PAIRING_CLOSED`,
   * `PAIRING_EXPIRED` or `PAIRING_LOCKED`.
   */
  submitRequest(input: SubmitPairingRequestInput): MeshResult<SubmittedPairingRequest>;
  /** Owner-only. Returns the pending device for SAS verification, if any. */
  getPending(
    auth: DeviceAuth,
    sessionId: string,
  ): MeshResult<{ status: PairingStatus; pendingDevice: PendingDevice | null }>;
  /** Owner-only. */
  approve(auth: DeviceAuth, input: ApprovePairingInput): MeshResult<{ deviceId: string }>;
  /** Owner-only. */
  cancel(auth: DeviceAuth, sessionId: string): MeshResult<void>;
  /** Joining device polls (or subscribes) for approval. */
  getSession(sessionId: string, codeHash: string): MeshResult<PairingSessionView>;
  /** Joining device confirms it stored the key; secrets are purged shortly after. */
  ackClaim(sessionId: string, codeHash: string): MeshResult<void>;
}

/** Local persistence of `~/.dev-mesh/credentials.json` (mode `0600`). */
export interface ICredentialStore {
  load(): MeshResult<LocalCredentials | null>;
  save(credentials: LocalCredentials): MeshResult<void>;
  clear(): MeshResult<void>;
}

/**
 * A peer whose keys a human verified on this machine (SAS-checked at pairing).
 * Keys that merely appear in the control plane's device list are never pins.
 */
export interface PinnedDevice {
  readonly deviceId: string;
  readonly name: string;
  readonly role: DeviceRole;
  readonly signPublicKey: string;
  readonly exchangePublicKey?: string | undefined;
}

/** Local store of {@link PinnedDevice}s (`~/.dev-mesh/trust-cache.json`). */
export interface ITrustStore {
  get(deviceId: string): Promise<PinnedDevice | null>;
  pin(device: PinnedDevice): Promise<void>;
}

export interface SendInboxItemInput {
  /** Optional client-chosen id, so a retried send stays idempotent. */
  readonly itemId?: string | undefined;
  /** Base64url AES-256-GCM ciphertext of the {@link InboxPayload}. */
  readonly ciphertext: string;
  readonly nonce: string;
  readonly keyVersion: number;
  /** The only plaintext classification metadata. */
  readonly kind: InboxKind;
  readonly sourceDeviceId?: string | undefined;
  /** Epoch ms; the control plane schedules the unpinned deletion. */
  readonly expiresAt?: number | undefined;
}

export interface SentInboxItem {
  readonly id: string;
  readonly expiresAt?: number | undefined;
}

export interface ListInboxItemsInput {
  readonly cursor?: string | undefined;
  /** At most 50. */
  readonly limit?: number | undefined;
}

export interface InboxPage {
  /** Newest first. */
  readonly items: readonly InboxItemRecord[];
  readonly nextCursor?: string | undefined;
}

/** Mesh Inbox (`inboxItems.*`). Items are opaque ciphertext to the control plane. */
export interface IInboxPort {
  /** Any non-revoked device, including `guest`. */
  send(auth: DeviceAuth, input: SendInboxItemInput): MeshResult<SentInboxItem>;
  list(auth: DeviceAuth, input?: ListInboxItemsInput): MeshResult<InboxPage>;
  /** Owner or the source device. */
  togglePin(auth: DeviceAuth, itemId: string): MeshResult<void>;
  /** Owner or the source device. */
  remove(auth: DeviceAuth, itemId: string): MeshResult<void>;
}

/** Host telemetry (`devices.updateTelemetry`). Owner and runner only. */
export interface ITelemetryPort {
  updateTelemetry(auth: DeviceAuth, telemetry: TelemetrySnapshot): MeshResult<void>;
}

/** Input of {@link IActionPort.upsertFromHost}. The target is the calling device. */
export interface UpsertActionFromHostInput {
  readonly definition: ActionDefinition;
  /** `computeActionVersionHash(definition)`; the control plane recomputes and compares. */
  readonly versionHash: string;
}

/** Input of {@link IActionPort.proposeRemoteEdit}. */
export interface ProposeRemoteEditInput {
  /** Absent when the owner proposes a brand-new action for `targetDeviceId`. */
  readonly actionId?: string | undefined;
  readonly targetDeviceId: string;
  readonly definition: ActionDefinition;
  readonly versionHash: string;
  /** Ed25519 signature over the `action-proposal/v1` payload; needed for `trustOwners` hosts. */
  readonly proposerSignature?: string | undefined;
  /** `issuedAt` covered by `proposerSignature`. */
  readonly proposedAt: number;
}

export interface SetActionApprovalInput {
  readonly actionId: string;
  /** The hash the human reviewed; a concurrent edit makes the call fail instead of approving it. */
  readonly versionHash: string;
  readonly status: ActionApprovalStatus;
}

export interface ListActionsInput {
  readonly targetDeviceId?: string | undefined;
}

/** Input of {@link IActionPort.triggerRun}: the already-signed request, verbatim. */
export type TriggerRunInput = ActionRunRequest;

export interface TriggeredRun {
  /** Control-plane row id. */
  readonly id: string;
  readonly runId: string;
  readonly status: "queued";
}

export interface ClaimRunInput {
  readonly runId: string;
}

export interface CompleteRunInput {
  readonly runId: string;
  readonly status: ActionRunFinalStatus;
  readonly exitCode?: number | undefined;
  /** Required when `status` is `rejected`. */
  readonly rejectionReason?: ActionRunRejectionReason | undefined;
  /** base64url, at most `ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS` characters. */
  readonly outputCiphertext?: string | undefined;
  readonly outputNonce?: string | undefined;
  readonly outputKeyVersion?: number | undefined;
  readonly finishedAt: number;
}

export interface ListRunsInput {
  readonly targetDeviceId?: string | undefined;
  readonly status?: ActionRunStatus | undefined;
  readonly cursor?: string | undefined;
  /** At most 50. */
  readonly limit?: number | undefined;
}

export interface ActionRunPage {
  /** Newest first. */
  readonly runs: readonly ActionRun[];
  readonly nextCursor?: string | undefined;
}

/**
 * Declared actions and signed runs (`actions.*`, `actionRuns.*`, ADR 0009).
 * The control plane stores and gates; the runner host remains the authority
 * and re-verifies every run (`verifyActionRunOnRunner`).
 */
export interface IActionPort {
  /** Runner or owner registering an action on itself; stored as `approved`. */
  upsertFromHost(auth: DeviceAuth, input: UpsertActionFromHostInput): MeshResult<ActionRecord>;
  /**
   * Owner-only, for an action targeting another device. A change to any
   * hashed field becomes `pending_approval`; a change that leaves the hash
   * unchanged (presets, label) keeps the current status.
   */
  proposeRemoteEdit(auth: DeviceAuth, input: ProposeRemoteEditInput): MeshResult<ActionRecord>;
  /** Only the action's `targetDeviceId` itself may call this. */
  setApprovalStatus(auth: DeviceAuth, input: SetActionApprovalInput): MeshResult<ActionRecord>;
  /** Any non-revoked device may read the catalog (no secrets in it). */
  listActions(auth: DeviceAuth, input?: ListActionsInput): MeshResult<ActionRecord[]>;
  /** Owner, or the target device itself. */
  removeAction(auth: DeviceAuth, actionId: string): MeshResult<void>;
  /** Owner-only; rejects `guest` and `runner`, and a revoked or unknown target. Stores `queued`. */
  triggerRun(auth: DeviceAuth, input: TriggerRunInput): MeshResult<TriggeredRun>;
  /** Only `targetDeviceId`; moves `queued` to `running` exactly once. */
  claimRun(auth: DeviceAuth, input: ClaimRunInput): MeshResult<ActionRun>;
  /** Only `targetDeviceId`; enforces the output budget. */
  completeRun(auth: DeviceAuth, input: CompleteRunInput): MeshResult<ActionRun>;
  listRuns(auth: DeviceAuth, input?: ListRunsInput): MeshResult<ActionRunPage>;
}

/** Stops a live subscription. */
export type Unsubscribe = () => void;

export interface RunStreamHandlers {
  /** Always the complete current result set, never a diff. */
  readonly onRuns: (runs: readonly ActionRun[]) => void;
  readonly onError?: ((error: MeshError) => void) | undefined;
}

/** Realtime views over `actionRuns` (Convex reactive queries). */
export interface IRunStreamPort {
  /** Runner daemon: runs with `status === "queued"` for `targetDeviceId`, oldest first. */
  subscribeQueuedRuns(
    auth: DeviceAuth,
    input: { readonly targetDeviceId: string },
    handlers: RunStreamHandlers,
  ): Unsubscribe;
  /** Web/CLI: the newest runs of the workspace, optionally for one device. */
  subscribeRecentRuns(
    auth: DeviceAuth,
    input: { readonly targetDeviceId?: string | undefined; readonly limit?: number | undefined },
    handlers: RunStreamHandlers,
  ): Unsubscribe;
}
