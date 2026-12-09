import {
  deriveWorkspaceHash,
  generateDeviceToken,
  generateExchangeKeypair,
  generateSigningKeypair,
  generateWorkspaceKey,
  hashToken,
} from "@dev-mesh/crypto";
import type { ICredentialStore, IWorkspaceStore } from "@dev-mesh/domain/repositories";
import { LocalCredentialsSchema, PairingInvitePayloadSchema } from "@dev-mesh/domain/schemas";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import {
  fail,
  invalid,
  ok,
  parseDeviceProfile,
  type AppResult,
  type DeviceProfile,
} from "./shared";

export interface InitWorkspaceDeps {
  readonly workspaces: IWorkspaceStore;
  readonly credentials: ICredentialStore;
}

export interface InitWorkspaceInput {
  readonly convexUrl: string;
  readonly workspaceName: string;
  readonly device: DeviceProfile;
  /** Replace credentials that already exist on this machine. Default: refuse. */
  readonly overwrite?: boolean;
}

export interface InitWorkspaceOutput {
  readonly workspaceId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly role: DeviceRole;
  readonly keyVersion: number;
}

/**
 * First-run bootstrap: generates the `workspaceKey` and all device keys
 * locally, registers the workspace and its first `owner` device (only hashes
 * and public keys leave the machine), then persists credentials locally.
 */
export async function initWorkspace(
  deps: InitWorkspaceDeps,
  input: InitWorkspaceInput,
): Promise<AppResult<InitWorkspaceOutput>> {
  const url = PairingInvitePayloadSchema.shape.convexUrl.safeParse(input.convexUrl);
  if (!url.success) return invalid("convexUrl must be an http(s) URL");
  const workspaceName = input.workspaceName.trim();
  if (workspaceName.length === 0 || workspaceName.length > 64) {
    return invalid("workspaceName must be 1-64 characters");
  }

  const existing = await deps.credentials.load();
  if (existing.error) return fail(existing.error);
  if (existing.data !== null && input.overwrite !== true) {
    return invalid("This machine already holds workspace credentials; pass overwrite to replace");
  }

  const workspaceKey = generateWorkspaceKey();
  const deviceToken = generateDeviceToken();
  const [signing, exchange, workspaceHash, tokenHash] = await Promise.all([
    generateSigningKeypair(),
    generateExchangeKeypair(),
    deriveWorkspaceHash(workspaceKey),
    hashToken(deviceToken),
  ]);

  const device = parseDeviceProfile(input.device, {
    signPublicKey: signing.publicKey,
    exchangePublicKey: exchange.publicKey,
  });
  if (device.error) return fail(device.error);

  const created = await deps.workspaces.createWorkspace({
    workspaceHash,
    name: workspaceName,
    device: device.data,
    tokenHash,
  });
  if (created.error) return fail(created.error);

  const credentials = LocalCredentialsSchema.safeParse({
    convexUrl: url.data,
    workspaceId: created.data.workspace.id,
    deviceId: created.data.device.id,
    role: created.data.device.role,
    deviceName: created.data.device.name,
    deviceToken,
    signPublicKey: signing.publicKey,
    signPrivateKey: signing.privateKey,
    exchangePrivateKey: exchange.privateKey,
    workspaceKey,
    keyVersion: created.data.workspace.keyVersion,
  });
  if (!credentials.success) return invalid(`Invalid credentials: ${credentials.error.message}`);

  const saved = await deps.credentials.save(credentials.data);
  if (saved.error) {
    // The workspace already exists server-side and the id is only known after creation,
    // so the order cannot be swapped. Say so instead of leaving a silent orphan.
    return fail({
      ...saved.error,
      message:
        `The workspace was created on the control plane, but its credentials could not be saved ` +
        `(${saved.error.message}). The workspace ${created.data.workspace.id} is orphaned: ` +
        `fix the local problem and run init again with a new workspace.`,
    });
  }

  return ok({
    workspaceId: credentials.data.workspaceId,
    deviceId: credentials.data.deviceId,
    deviceName: credentials.data.deviceName,
    role: credentials.data.role,
    keyVersion: credentials.data.keyVersion,
  });
}
