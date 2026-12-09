import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import {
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
