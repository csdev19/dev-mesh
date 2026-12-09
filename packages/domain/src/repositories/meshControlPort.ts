import type { MeshError } from "../errors/meshErrors";
import type { CreateDeviceInput, Device, DeviceRole, LocalCredentials } from "../schemas/device";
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
  /** Workspace key sealed to the pending device's `exchangePublicKey`. */
  readonly encryptedWorkspaceKey: string;
  /** `SHA-256` of the freshly issued device token; the token itself is sealed away. */
  readonly issuedTokenHash: string;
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
  submitRequest(input: SubmitPairingRequestInput): MeshResult<{ sessionId: string }>;
  /** Owner-only. Returns the pending device for SAS verification, if any. */
  getPending(
    auth: DeviceAuth,
    sessionId: string,
  ): MeshResult<{ status: PairingStatus; pendingDevice: PendingDevice | null }>;
  /** Owner-only. */
  approve(auth: DeviceAuth, input: ApprovePairingInput): MeshResult<void>;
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
