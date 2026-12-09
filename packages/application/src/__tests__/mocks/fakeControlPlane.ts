import { createMeshError, type MeshError } from "@dev-mesh/domain/errors";
import type {
  ApprovePairingInput,
  CreateWorkspaceInput,
  CreateWorkspaceOutput,
  DeviceAuth,
  ICredentialStore,
  IPairingPort,
  ITrustStore,
  IWorkspaceStore,
  MeshResult,
  OpenPairingInput,
  OpenedPairing,
  PairingSessionView,
  PinnedDevice,
  SealedKeyForDevice,
  SubmitPairingRequestInput,
  SubmittedPairingRequest,
  WorkspaceRecord,
} from "@dev-mesh/domain/repositories";
import type {
  Device,
  LocalCredentials,
  PairingStatus,
  PendingDevice,
} from "@dev-mesh/domain/schemas";

const SESSION_TTL_MS = 5 * 60_000;
const MAX_FAILED_ATTEMPTS = 5;

interface Session {
  id: string;
  workspaceId: string;
  createdByDeviceId: string;
  codeHash: string;
  status: PairingStatus;
  expiresAt: number;
  failedAttempts: number;
  pendingDevice: PendingDevice | null;
  assignedRole?: Device["role"];
  encryptedWorkspaceKey: string | undefined;
  deviceId?: string;
}

export interface RecordedCall {
  readonly method: string;
  readonly args: unknown;
}

function failure<T>(code: MeshError["code"]): Awaited<MeshResult<T>> {
  return { data: null, error: createMeshError(code) };
}

function success<T>(data: T): Awaited<MeshResult<T>> {
  return { data, error: null };
}

/**
 * In-memory stand-in for the Convex control plane. Enforces the same auth and
 * pairing rules as the real backend and records every call (as JSON) so tests
 * can assert that no secret ever crossed the port.
 */
export class FakeControlPlane implements IWorkspaceStore, IPairingPort {
  now = 1_000_000;
  readonly calls: RecordedCall[] = [];
  readonly devices: Device[] = [];
  readonly sessions: Session[] = [];
  readonly rotations: SealedKeyForDevice[][] = [];
  /** Makes `ackClaim` fail, to exercise the joiner's retry path. */
  ackFailures = 0;
  private workspace: WorkspaceRecord | null = null;
  private counter = 0;

  private record(method: string, args: unknown): void {
    this.calls.push({ method, args: JSON.parse(JSON.stringify(args ?? null)) });
  }

  /** Everything the backend has ever been sent, as one string. */
  transcript(): string {
    return JSON.stringify(this.calls);
  }

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}${this.counter}`;
  }

  private authenticate(auth: DeviceAuth): Awaited<MeshResult<Device>> {
    const device = this.devices.find(
      (d) => d.tokenHash === auth.tokenHash && d.workspaceId === auth.workspaceId,
    );
    if (!device) return failure("UNAUTHORIZED");
    if (device.revokedAt !== undefined) return failure("DEVICE_REVOKED");
    return success(device);
  }

  private authenticateOwner(auth: DeviceAuth): Awaited<MeshResult<Device>> {
    const result = this.authenticate(auth);
    if (result.error) return result;
    return result.data.role === "owner" ? result : failure("UNAUTHORIZED");
  }

  // --- IWorkspaceStore -----------------------------------------------------

  async createWorkspace(input: CreateWorkspaceInput): MeshResult<CreateWorkspaceOutput> {
    this.record("createWorkspace", input);
    const workspace: WorkspaceRecord = {
      id: this.nextId("ws"),
      workspaceHash: input.workspaceHash,
      name: input.name,
      keyVersion: 1,
      createdAt: this.now,
    };
    this.workspace = workspace;
    const device: Device = {
      ...input.device,
      id: this.nextId("dev"),
      workspaceId: workspace.id,
      role: "owner",
      tokenHash: input.tokenHash,
      keyVersion: 1,
      createdAt: this.now,
    };
    this.devices.push(device);
    return success({ workspace, device });
  }

  async getWorkspace(auth: DeviceAuth): MeshResult<WorkspaceRecord> {
    this.record("getWorkspace", auth);
    const caller = this.authenticate(auth);
    if (caller.error) return caller;
    return success(this.workspace as WorkspaceRecord);
  }

  async listDevices(auth: DeviceAuth): MeshResult<Device[]> {
    this.record("listDevices", auth);
    const caller = this.authenticate(auth);
    if (caller.error) return caller;
    return success(this.devices.map((d) => ({ ...d })));
  }

  async revokeDevice(auth: DeviceAuth, deviceId: string): MeshResult<void> {
    this.record("revokeDevice", { auth, deviceId });
    const caller = this.authenticateOwner(auth);
    if (caller.error) return caller;
    const target = this.devices.find((d) => d.id === deviceId);
    if (!target) return failure("UNAUTHORIZED");
    target.revokedAt = this.now;
    return success(undefined);
  }

  async rotateWorkspaceKey(
    auth: DeviceAuth,
    sealedKeys: readonly SealedKeyForDevice[],
  ): MeshResult<{ keyVersion: number }> {
    this.record("rotateWorkspaceKey", { auth, sealedKeys });
    const caller = this.authenticateOwner(auth);
    if (caller.error) return caller;
    const workspace = this.workspace as WorkspaceRecord;
    this.workspace = { ...workspace, keyVersion: workspace.keyVersion + 1 };
    this.rotations.push([...sealedKeys]);
    return success({ keyVersion: workspace.keyVersion + 1 });
  }

  // --- IPairingPort --------------------------------------------------------

  async open(auth: DeviceAuth, input: OpenPairingInput): MeshResult<OpenedPairing> {
    this.record("open", { auth, input });
    const caller = this.authenticateOwner(auth);
    if (caller.error) return caller;
    const session: Session = {
      id: this.nextId("ps"),
      workspaceId: auth.workspaceId,
      createdByDeviceId: caller.data.id,
      codeHash: input.codeHash,
      status: "open",
      expiresAt: this.now + SESSION_TTL_MS,
      failedAttempts: 0,
      pendingDevice: null,
      encryptedWorkspaceKey: undefined,
    };
    this.sessions.push(session);
    return success({ sessionId: session.id, expiresAt: session.expiresAt });
  }

  async submitRequest(input: SubmitPairingRequestInput): MeshResult<SubmittedPairingRequest> {
    this.record("submitRequest", input);
    const match = this.sessions.find((s) => s.codeHash === input.codeHash);
    if (!match) {
      // Wrong code: count against the open session(s); lock after 5 failures.
      const open = this.sessions.filter((s) => s.status === "open" && this.now <= s.expiresAt);
      if (open.length === 0) return failure("PAIRING_CLOSED");
      for (const session of open) {
        session.failedAttempts += 1;
        if (session.failedAttempts >= MAX_FAILED_ATTEMPTS) session.status = "cancelled";
      }
      return failure("PAIRING_CLOSED");
    }
    if (match.status === "cancelled") return failure("PAIRING_LOCKED");
    if (match.status === "expired" || this.now > match.expiresAt) {
      match.status = "expired";
      return failure("PAIRING_EXPIRED");
    }
    if (match.status !== "open") return failure("PAIRING_CLOSED");
    match.status = "pending";
    match.pendingDevice = input.device;
    const owner = this.devices.find((d) => d.id === match.createdByDeviceId) as Device;
    return success({
      sessionId: match.id,
      owner: { deviceId: owner.id, name: owner.name, signPublicKey: owner.signPublicKey },
    });
  }

  async getPending(
    auth: DeviceAuth,
    sessionId: string,
  ): MeshResult<{ status: PairingStatus; pendingDevice: PendingDevice | null }> {
    this.record("getPending", { auth, sessionId });
    const caller = this.authenticateOwner(auth);
    if (caller.error) return caller;
    const session = this.sessions.find((s) => s.id === sessionId);
    if (!session || session.workspaceId !== auth.workspaceId) return failure("PAIRING_CLOSED");
    return success({ status: session.status, pendingDevice: session.pendingDevice });
  }

  async approve(auth: DeviceAuth, input: ApprovePairingInput): MeshResult<{ deviceId: string }> {
    this.record("approve", { auth, input });
    const caller = this.authenticateOwner(auth);
    if (caller.error) return caller;
    const session = this.sessions.find((s) => s.id === input.sessionId);
    if (!session || session.status !== "pending" || !session.pendingDevice) {
      return failure("PAIRING_CLOSED");
    }
    const row: Device = {
      ...session.pendingDevice,
      id: this.nextId("dev"),
      workspaceId: session.workspaceId,
      role: input.assignedRole,
      tokenHash: input.issuedTokenHash,
      keyVersion: (this.workspace as WorkspaceRecord).keyVersion,
      createdAt: this.now,
    };
    this.devices.push(row);
    session.status = "approved";
    session.assignedRole = input.assignedRole;
    session.encryptedWorkspaceKey = input.encryptedWorkspaceKey;
    session.deviceId = row.id;
    return success({ deviceId: row.id });
  }

  async cancel(auth: DeviceAuth, sessionId: string): MeshResult<void> {
    this.record("cancel", { auth, sessionId });
    const caller = this.authenticateOwner(auth);
    if (caller.error) return caller;
    const session = this.sessions.find((s) => s.id === sessionId);
    if (!session) return failure("PAIRING_CLOSED");
    session.status = "cancelled";
    return success(undefined);
  }

  async getSession(sessionId: string, codeHash: string): MeshResult<PairingSessionView> {
    this.record("getSession", { sessionId, codeHash });
    const session = this.sessions.find((s) => s.id === sessionId && s.codeHash === codeHash);
    if (!session) return failure("PAIRING_CLOSED");
    if (session.status === "open" || session.status === "pending") {
      if (this.now > session.expiresAt) session.status = "expired";
    }
    return success({
      sessionId: session.id,
      status: session.status,
      ...(session.status === "approved"
        ? {
            assignedRole: session.assignedRole,
            encryptedWorkspaceKey: session.encryptedWorkspaceKey,
            workspaceId: session.workspaceId,
            deviceId: session.deviceId,
          }
        : {}),
    } as PairingSessionView);
  }

  async ackClaim(sessionId: string, codeHash: string): MeshResult<void> {
    this.record("ackClaim", { sessionId, codeHash });
    if (this.ackFailures > 0) {
      this.ackFailures -= 1;
      return failure("PAIRING_CLOSED");
    }
    const session = this.sessions.find((s) => s.id === sessionId && s.codeHash === codeHash);
    if (!session || session.status !== "approved") return failure("PAIRING_CLOSED");
    session.encryptedWorkspaceKey = undefined;
    return success(undefined);
  }
}

/** One per simulated machine; stands in for `~/.dev-mesh/credentials.json`. */
export class FakeCredentialStore implements ICredentialStore {
  current: LocalCredentials | null = null;
  saveCount = 0;

  async load(): MeshResult<LocalCredentials | null> {
    return success(this.current);
  }

  async save(credentials: LocalCredentials): MeshResult<void> {
    this.current = credentials;
    this.saveCount += 1;
    return success(undefined);
  }

  async clear(): MeshResult<void> {
    this.current = null;
    return success(undefined);
  }
}

/** One per simulated machine; stands in for `~/.dev-mesh/trust-cache.json`. */
export class FakeTrustStore implements ITrustStore {
  readonly pins = new Map<string, PinnedDevice>();

  async get(deviceId: string): Promise<PinnedDevice | null> {
    return this.pins.get(deviceId) ?? null;
  }

  async pin(device: PinnedDevice): Promise<void> {
    this.pins.set(device.deviceId, device);
  }
}
