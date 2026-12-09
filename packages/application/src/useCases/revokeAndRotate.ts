import {
  deriveExchangePublicKey,
  generateWorkspaceKey,
  openWorkspaceKey,
  sealWorkspaceKey,
} from "@dev-mesh/crypto";
import { createMeshError } from "@dev-mesh/domain/errors";
import type {
  ICredentialStore,
  ITrustStore,
  IWorkspaceStore,
  SealedKeyForDevice,
} from "@dev-mesh/domain/repositories";
import { isDeviceActive } from "@dev-mesh/domain/schemas";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";
import { authOf, fail, invalid, ok, requireOwner, type AppResult } from "./shared";
import { parseEnvelope, serializeEnvelope, signEnvelope, verifyEnvelope } from "./signedEnvelope";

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
  /** Pins made at pairing time: the only keys a rotation will seal to. */
  readonly trust: ITrustStore;
}

export interface RotateWorkspaceKeyInput {
  readonly credentials: LocalCredentials;
}

export interface RotateWorkspaceKeyOutput {
  readonly keyVersion: number;
  /** Other devices that received the new key (never includes revoked ones or this device). */
  readonly deviceIds: readonly string[];
}

/**
 * Owner-only. Generates a new `workspaceKey`, seals it separately to every
 * other non-revoked device, signs each box with this device's signing key,
 * sends only the signed envelopes, and updates the local credentials.
 *
 * Recipients are chosen by what a human verified at pairing, not by what the
 * control plane lists: a device that is not pinned on this machine, or whose
 * listed keys differ from its pin, makes the whole rotation fail before
 * anything is sent. Otherwise a compromised control plane could add a device
 * with its own exchange key and receive the new workspace key.
 */
export async function rotateWorkspaceKey(
  deps: RotateWorkspaceKeyDeps,
  input: RotateWorkspaceKeyInput,
): Promise<AppResult<RotateWorkspaceKeyOutput>> {
  const owner = requireOwner(input.credentials);
  if (owner.error) return fail(owner.error);
  const { credentials } = input;
  const auth = await authOf(credentials);

  const workspace = await deps.workspaces.getWorkspace(auth);
  if (workspace.error) return fail(workspace.error);
  const devices = await deps.workspaces.listDevices(auth);
  if (devices.error) return fail(devices.error);

  const recipients: { id: string; exchangePublicKey: string }[] = [];
  const refusals: string[] = [];
  for (const device of devices.data.filter(isDeviceActive)) {
    if (device.id === credentials.deviceId) continue;
    const pin = await deps.trust.get(device.id);
    if (pin === null) {
      refusals.push(`${device.name} (${device.id}) was never verified on this machine`);
    } else if (
      device.exchangePublicKey === undefined ||
      pin.signPublicKey !== device.signPublicKey ||
      pin.exchangePublicKey !== device.exchangePublicKey
    ) {
      refusals.push(
        `${device.name} (${device.id}) now presents different keys than when it was paired`,
      );
    } else {
      recipients.push({ id: device.id, exchangePublicKey: pin.exchangePublicKey });
    }
  }
  if (refusals.length > 0) {
    return invalid(
      `Refusing to rotate the workspace key: ${refusals.join("; ")}. ` +
        "Revoke the device or pair it again from this machine.",
    );
  }

  const newKey = generateWorkspaceKey();
  const nextVersion = workspace.data.keyVersion + 1;
  const sealedKeys: SealedKeyForDevice[] = [];
  for (const recipient of recipients) {
    const context = workspaceKeyRotationContext(credentials.workspaceId, recipient.id, nextVersion);
    const box = await sealWorkspaceKey(recipient.exchangePublicKey, newKey, context);
    const envelope = await signEnvelope(credentials.signPrivateKey, {
      purpose: "workspace-key-rotation",
      context,
      keyVersion: nextVersion,
      signerDeviceId: credentials.deviceId,
      recipientExchangePublicKey: recipient.exchangePublicKey,
      box,
    });
    sealedKeys.push({ deviceId: recipient.id, encryptedWorkspaceKey: serializeEnvelope(envelope) });
  }

  const rotated = await deps.workspaces.rotateWorkspaceKey(auth, sealedKeys);
  if (rotated.error) return fail(rotated.error);

  const saved = await deps.credentials.save({
    ...credentials,
    workspaceKey: newKey,
    keyVersion: rotated.data.keyVersion,
  });
  if (saved.error) return fail(saved.error);

  return ok({ keyVersion: rotated.data.keyVersion, deviceIds: sealedKeys.map((s) => s.deviceId) });
}

export interface OpenSealedWorkspaceKeyInput {
  readonly credentials: LocalCredentials;
  /** Pins made at pairing time; the signer must be a pinned owner. */
  readonly trust: ITrustStore;
  /** The `encryptedWorkspaceKey` string addressed to this device. */
  readonly encryptedWorkspaceKey: string;
  readonly keyVersion: number;
}

/**
 * Receiving side of a rotation. Accepts the new `workspaceKey` only when the
 * envelope is signed by a pinned owner, is addressed to this device's own
 * exchange key, and carries a key version newer than the one already held
 * (so a replayed or downgraded envelope cannot roll the key back).
 */
export async function openSealedWorkspaceKey(
  input: OpenSealedWorkspaceKeyInput,
): Promise<AppResult<string>> {
  const { credentials } = input;
  if (input.keyVersion <= credentials.keyVersion) {
    return fail(
      createMeshError(
        "DECRYPT_FAILED",
        `Refusing workspace key version ${String(input.keyVersion)}: this device already holds version ` +
          `${String(credentials.keyVersion)} (possible replay or downgrade).`,
      ),
    );
  }
  const envelope = parseEnvelope(input.encryptedWorkspaceKey);
  if (envelope === null || !credentials.exchangePrivateKey) {
    return fail(createMeshError("DECRYPT_FAILED", "No usable sealed key or exchange key."));
  }
  const context = workspaceKeyRotationContext(
    credentials.workspaceId,
    credentials.deviceId,
    input.keyVersion,
  );
  const ownExchangeKey = await deriveExchangePublicKey(credentials.exchangePrivateKey).catch(
    () => null,
  );
  if (
    envelope.purpose !== "workspace-key-rotation" ||
    envelope.context !== context ||
    envelope.keyVersion !== input.keyVersion ||
    envelope.recipientExchangePublicKey !== ownExchangeKey
  ) {
    return fail(
      createMeshError(
        "DECRYPT_FAILED",
        "The sealed key is not addressed to this device and version.",
      ),
    );
  }
  const signer = await input.trust.get(envelope.signerDeviceId);
  if (signer === null || signer.role !== "owner") {
    return fail(
      createMeshError(
        "INVALID_SIGNATURE",
        "The workspace key was signed by a device that is not a pinned owner on this machine.",
      ),
    );
  }
  if (!(await verifyEnvelope(envelope, signer.signPublicKey))) {
    return fail(
      createMeshError("INVALID_SIGNATURE", "The workspace key is not signed by its pinned owner."),
    );
  }
  const opened = await openWorkspaceKey(credentials.exchangePrivateKey, envelope.box, context);
  return opened.error ? fail(opened.error) : ok(opened.data);
}
