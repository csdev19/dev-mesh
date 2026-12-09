import { generateWorkspaceKey, openWorkspaceKey, sealWorkspaceKey } from "@dev-mesh/crypto";
import { createMeshError } from "@dev-mesh/domain/errors";
import type {
  ICredentialStore,
  IWorkspaceStore,
  SealedKeyForDevice,
} from "@dev-mesh/domain/repositories";
import { isDeviceActive } from "@dev-mesh/domain/schemas";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";
import {
  authOf,
  fail,
  invalid,
  ok,
  parseSealedBox,
  requireOwner,
  serializeSealedBox,
  type AppResult,
} from "./shared";

/** Binds a rotated key to its workspace, recipient device and version. */
export function workspaceKeyRotationContext(
  workspaceId: string,
  deviceId: string,
  keyVersion: number,
): string {
  return `workspace-key/${workspaceId}/${deviceId}/${keyVersion}`;
}

export interface RevokeDeviceDeps {
  readonly workspaces: IWorkspaceStore;
}

export interface RevokeDeviceInput {
  readonly credentials: LocalCredentials;
  readonly deviceId: string;
}

/**
 * Owner-only. Blocks the device's token immediately. The device may still hold
 * the old `workspaceKey`: follow with {@link rotateWorkspaceKey}.
 */
export async function revokeDevice(
  deps: RevokeDeviceDeps,
  input: RevokeDeviceInput,
): Promise<AppResult<null>> {
  const owner = requireOwner(input.credentials);
  if (owner.error) return fail(owner.error);
  if (input.deviceId === input.credentials.deviceId) {
    return invalid("An owner cannot revoke its own device");
  }
  const revoked = await deps.workspaces.revokeDevice(
    await authOf(input.credentials),
    input.deviceId,
  );
  return revoked.error ? fail(revoked.error) : ok(null);
}

export interface RotateWorkspaceKeyDeps {
  readonly workspaces: IWorkspaceStore;
  readonly credentials: ICredentialStore;
}

export interface RotateWorkspaceKeyInput {
  readonly credentials: LocalCredentials;
}

export interface RotateWorkspaceKeyOutput {
  readonly keyVersion: number;
  /** Devices that received the new key (never includes revoked ones). */
  readonly deviceIds: readonly string[];
}

/**
 * Owner-only. Generates a new `workspaceKey`, seals it separately to every
 * non-revoked device's exchange key, sends only the sealed boxes, and updates
 * the local credentials. Fails without side effects if any active device has
 * no exchange key to seal to.
 */
export async function rotateWorkspaceKey(
  deps: RotateWorkspaceKeyDeps,
  input: RotateWorkspaceKeyInput,
): Promise<AppResult<RotateWorkspaceKeyOutput>> {
  const owner = requireOwner(input.credentials);
  if (owner.error) return fail(owner.error);
  const auth = await authOf(input.credentials);

  const workspace = await deps.workspaces.getWorkspace(auth);
  if (workspace.error) return fail(workspace.error);
  const devices = await deps.workspaces.listDevices(auth);
  if (devices.error) return fail(devices.error);

  const active = devices.data.filter(isDeviceActive);
  const unreachable = active.filter((device) => !device.exchangePublicKey);
  if (unreachable.length > 0) {
    return invalid(
      `Cannot seal the new key to: ${unreachable.map((device) => device.name).join(", ")}`,
    );
  }

  const newKey = generateWorkspaceKey();
  const nextVersion = workspace.data.keyVersion + 1;
  const sealedKeys: SealedKeyForDevice[] = [];
  for (const device of active) {
    const box = await sealWorkspaceKey(
      device.exchangePublicKey as string,
      newKey,
      workspaceKeyRotationContext(input.credentials.workspaceId, device.id, nextVersion),
    );
    sealedKeys.push({ deviceId: device.id, encryptedWorkspaceKey: serializeSealedBox(box) });
  }

  const rotated = await deps.workspaces.rotateWorkspaceKey(auth, sealedKeys);
  if (rotated.error) return fail(rotated.error);

  const saved = await deps.credentials.save({
    ...input.credentials,
    workspaceKey: newKey,
    keyVersion: rotated.data.keyVersion,
  });
  if (saved.error) return fail(saved.error);

  return ok({ keyVersion: rotated.data.keyVersion, deviceIds: sealedKeys.map((s) => s.deviceId) });
}

export interface OpenSealedWorkspaceKeyInput {
  readonly credentials: LocalCredentials;
  /** The `encryptedWorkspaceKey` string addressed to this device. */
  readonly encryptedWorkspaceKey: string;
  readonly keyVersion: number;
}

/** Receiving side of a rotation: opens a sealed `workspaceKey` with the local exchange key. */
export async function openSealedWorkspaceKey(
  input: OpenSealedWorkspaceKeyInput,
): Promise<AppResult<string>> {
  const { credentials } = input;
  const box = parseSealedBox(input.encryptedWorkspaceKey);
  if (box === null || !credentials.exchangePrivateKey) {
    return fail(createMeshError("DECRYPT_FAILED", "No usable sealed key or exchange key."));
  }
  const opened = await openWorkspaceKey(
    credentials.exchangePrivateKey,
    box,
    workspaceKeyRotationContext(credentials.workspaceId, credentials.deviceId, input.keyVersion),
  );
  return opened.error ? fail(opened.error) : ok(opened.data);
}
