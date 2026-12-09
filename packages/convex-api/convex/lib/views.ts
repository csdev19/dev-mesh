import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import {
  actionApprovalStatusValidator,
  directoryTransportValidator,
  actionParamValidator,
  actionPresetValidator,
  actionRunStatusValidator,
  inboxKindValidator,
  platformValidator,
  roleValidator,
  telemetrySnapshotValidator,
} from "../schema";

/**
 * Client-facing shapes. `tokenHash` is the bearer credential and is
 * deliberately absent from every view: a guest listing devices must never
 * learn an owner's hash.
 */

export const publicDeviceValidator = v.object({
  id: v.string(),
  workspaceId: v.string(),
  name: v.string(),
  role: roleValidator,
  platform: platformValidator,
  arch: v.optional(v.string()),
  capabilities: v.array(v.string()),
  tailscaleHost: v.optional(v.string()),
  signPublicKey: v.string(),
  exchangePublicKey: v.optional(v.string()),
  keyVersion: v.number(),
  telemetry: v.optional(telemetrySnapshotValidator),
  createdAt: v.number(),
  revokedAt: v.optional(v.number()),
});

export function toPublicDevice(device: Doc<"devices">) {
  return {
    id: device._id as string,
    workspaceId: device.workspaceId as string,
    name: device.name,
    role: device.role,
    platform: device.platform,
    ...(device.arch !== undefined ? { arch: device.arch } : {}),
    capabilities: device.capabilities,
    ...(device.tailscaleHost !== undefined ? { tailscaleHost: device.tailscaleHost } : {}),
    signPublicKey: device.signPublicKey,
    ...(device.exchangePublicKey !== undefined
      ? { exchangePublicKey: device.exchangePublicKey }
      : {}),
    keyVersion: device.keyVersion,
    ...(device.telemetry !== undefined ? { telemetry: device.telemetry } : {}),
    createdAt: device.createdAt,
    ...(device.revokedAt !== undefined ? { revokedAt: device.revokedAt } : {}),
  };
}

export const workspaceRecordValidator = v.object({
  id: v.string(),
  workspaceHash: v.string(),
  name: v.string(),
  keyVersion: v.number(),
  createdAt: v.number(),
});

export function toWorkspaceRecord(workspace: Doc<"workspaces">) {
  return {
    id: workspace._id as string,
    workspaceHash: workspace.workspaceHash,
    name: workspace.name,
    keyVersion: workspace.keyVersion,
    createdAt: workspace.createdAt,
  };
}

/** A Mesh Inbox item as clients see it: ciphertext only, never plaintext. */
export const publicInboxItemValidator = v.object({
  id: v.string(),
  ciphertext: v.string(),
  nonce: v.string(),
  keyVersion: v.number(),
  kind: inboxKindValidator,
  sourceDeviceId: v.string(),
  pinned: v.boolean(),
  hasSecretWarning: v.boolean(),
  projectTag: v.optional(v.string()),
  createdAt: v.number(),
  expiresAt: v.optional(v.number()),
});

export function toPublicInboxItem(item: Doc<"inboxItems">) {
  return {
    id: item._id as string,
    ciphertext: item.ciphertext,
    nonce: item.nonce,
    keyVersion: item.keyVersion,
    kind: item.kind,
    sourceDeviceId: item.sourceDeviceId as string,
    pinned: item.pinned,
    hasSecretWarning: item.hasSecretWarning,
    ...(item.projectTag !== undefined ? { projectTag: item.projectTag } : {}),
    createdAt: item.createdAt,
    ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
  };
}

/** An action catalog row as clients see it. Nothing in it is secret. */
export const publicActionValidator = v.object({
  id: v.string(),
  workspaceId: v.string(),
  targetDeviceId: v.string(),
  slug: v.string(),
  label: v.string(),
  description: v.optional(v.string()),
  projectTag: v.optional(v.string()),
  executable: v.string(),
  argsTemplate: v.array(v.string()),
  paramsSchema: v.array(actionParamValidator),
  cwd: v.string(),
  timeoutMs: v.number(),
  presets: v.array(actionPresetValidator),
  approvalStatus: actionApprovalStatusValidator,
  versionHash: v.string(),
  proposedByDeviceId: v.string(),
  proposerSignature: v.optional(v.string()),
  proposedAt: v.optional(v.number()),
  updatedAt: v.number(),
});

export function toPublicAction(action: Doc<"actions">) {
  return {
    id: action._id as string,
    workspaceId: action.workspaceId as string,
    targetDeviceId: action.targetDeviceId as string,
    slug: action.slug,
    label: action.label,
    ...(action.description !== undefined ? { description: action.description } : {}),
    ...(action.projectTag !== undefined ? { projectTag: action.projectTag } : {}),
    executable: action.executable,
    argsTemplate: action.argsTemplate,
    paramsSchema: action.paramsSchema,
    cwd: action.cwd,
    timeoutMs: action.timeoutMs,
    presets: action.presets,
    approvalStatus: action.approvalStatus,
    versionHash: action.versionHash,
    proposedByDeviceId: action.proposedByDeviceId as string,
    ...(action.proposerSignature !== undefined
      ? { proposerSignature: action.proposerSignature }
      : {}),
    ...(action.proposedAt !== undefined ? { proposedAt: action.proposedAt } : {}),
    updatedAt: action.updatedAt,
  };
}

/**
 * A run as clients see it: the signed request verbatim plus the lifecycle.
 * `params` are plaintext metadata by design; only the output is ciphertext.
 */
export const publicActionRunValidator = v.object({
  id: v.string(),
  runId: v.string(),
  workspaceId: v.string(),
  actionId: v.string(),
  actionVersionHash: v.string(),
  targetDeviceId: v.string(),
  issuerDeviceId: v.string(),
  params: v.record(v.string(), v.string()),
  cwd: v.string(),
  issuedAt: v.number(),
  nonce: v.string(),
  expiresAt: v.number(),
  signature: v.string(),
  status: actionRunStatusValidator,
  exitCode: v.optional(v.number()),
  rejectionReason: v.optional(v.string()),
  outputCiphertext: v.optional(v.string()),
  outputNonce: v.optional(v.string()),
  outputKeyVersion: v.optional(v.number()),
  startedAt: v.optional(v.number()),
  finishedAt: v.optional(v.number()),
});

/**
 * Who may receive a run's encrypted output tail: owner devices and the run's
 * own target device. A guest, or a runner that is not the target, still gets
 * the row (status, params, exit code) but never `outputCiphertext`,
 * `outputNonce` or `outputKeyVersion`. This server-side filter is the only
 * per-role secrecy of the output: guests hold the workspaceKey (they read the
 * inbox with it), so the ciphertext itself would not stop them.
 */
export function canReadRunOutput(
  viewer: { readonly _id: unknown; readonly role: string },
  run: { readonly targetDeviceId: unknown },
): boolean {
  return viewer.role === "owner" || viewer._id === run.targetDeviceId;
}

export function toPublicActionRun(run: Doc<"actionRuns">, includeOutput: boolean) {
  return {
    id: run._id as string,
    runId: run.runId,
    workspaceId: run.workspaceId as string,
    actionId: run.actionId as string,
    actionVersionHash: run.actionVersionHash,
    targetDeviceId: run.targetDeviceId as string,
    issuerDeviceId: run.issuerDeviceId as string,
    params: run.params,
    cwd: run.cwd,
    issuedAt: run.issuedAt,
    nonce: run.nonce,
    expiresAt: run.expiresAt,
    signature: run.signature,
    status: run.status,
    ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
    ...(run.rejectionReason !== undefined ? { rejectionReason: run.rejectionReason } : {}),
    ...(includeOutput && run.outputCiphertext !== undefined
      ? { outputCiphertext: run.outputCiphertext }
      : {}),
    ...(includeOutput && run.outputNonce !== undefined ? { outputNonce: run.outputNonce } : {}),
    ...(includeOutput && run.outputKeyVersion !== undefined
      ? { outputKeyVersion: run.outputKeyVersion }
      : {}),
    ...(run.startedAt !== undefined ? { startedAt: run.startedAt } : {}),
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
  };
}

export const publicSessionValidator = v.object({
  id: v.string(),
  deviceId: v.string(),
  tmuxName: v.string(),
  windows: v.number(),
  attachedClients: v.number(),
  transport: directoryTransportValidator,
  endpointUrl: v.string(),
  updatedAt: v.number(),
});

export function toPublicSession(row: Doc<"sessions">) {
  return {
    id: row._id as string,
    deviceId: row.deviceId as string,
    tmuxName: row.tmuxName,
    windows: row.windows,
    attachedClients: row.attachedClients,
    transport: row.transport,
    endpointUrl: row.endpointUrl,
    updatedAt: row.updatedAt,
  };
}

export const publicPreviewValidator = v.object({
  id: v.string(),
  deviceId: v.string(),
  localPort: v.number(),
  label: v.string(),
  projectTag: v.optional(v.string()),
  transport: directoryTransportValidator,
  httpsUrl: v.string(),
  active: v.boolean(),
  updatedAt: v.number(),
});

export function toPublicPreview(row: Doc<"previews">) {
  return {
    id: row._id as string,
    deviceId: row.deviceId as string,
    localPort: row.localPort,
    label: row.label,
    ...(row.projectTag !== undefined ? { projectTag: row.projectTag } : {}),
    transport: row.transport,
    httpsUrl: row.httpsUrl,
    active: row.active,
    updatedAt: row.updatedAt,
  };
}
