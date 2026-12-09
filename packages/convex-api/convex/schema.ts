import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const roleValidator = v.union(v.literal("owner"), v.literal("runner"), v.literal("guest"));

export const platformValidator = v.union(
  v.literal("linux"),
  v.literal("macos"),
  v.literal("windows"),
  v.literal("android"),
  v.literal("ios"),
  v.literal("web"),
);

export const inboxKindValidator = v.union(
  v.literal("url"),
  v.literal("localhost_url"),
  v.literal("command"),
  v.literal("code"),
  v.literal("json"),
  v.literal("diff"),
  v.literal("error"),
  v.literal("note"),
);

export const pairingStatusValidator = v.union(
  v.literal("open"),
  v.literal("pending"),
  v.literal("approved"),
  v.literal("cancelled"),
  v.literal("expired"),
);

/** Self-reported device fields shared by `devices` and `pairingSessions.pendingDevice`. */
export const deviceInfoFields = {
  name: v.string(),
  platform: platformValidator,
  arch: v.optional(v.string()),
  capabilities: v.array(v.string()),
  tailscaleHost: v.optional(v.string()),
  signPublicKey: v.string(),
};

/** Throttled device load snapshot written by `devices.updateTelemetry`. */
export const telemetrySnapshotValidator = v.object({
  cpuPct: v.number(),
  memPct: v.number(),
  gpuAvailable: v.boolean(),
  gpuUtilPct: v.optional(v.number()),
  activeRuns: v.number(),
  updatedAt: v.number(),
});

export const pendingDeviceValidator = v.object({
  ...deviceInfoFields,
  exchangePublicKey: v.string(),
});

export default defineSchema({
  // Template tables used by apps/fullstack-fn-and-convex.
  categories: defineTable({
    name: v.string(),
    type: v.union(v.literal("general"), v.literal("user-personal")),
  }).index("by_type", ["type"]),
  todos: defineTable({
    title: v.string(),
    completed: v.boolean(),
    subject: v.string(),
  }).index("by_subject", ["subject"]),

  // Dev Mesh control plane (docs/architecture/03-data-model.md).
  workspaces: defineTable({
    workspaceHash: v.string(),
    name: v.string(),
    keyVersion: v.number(),
    createdAt: v.number(),
  }).index("by_workspaceHash", ["workspaceHash"]),

  devices: defineTable({
    workspaceId: v.id("workspaces"),
    ...deviceInfoFields,
    role: roleValidator,
    /** X25519 public key; target of sealed `workspaceKey` deliveries on rotation. */
    exchangePublicKey: v.optional(v.string()),
    /** Hex `SHA-256(deviceToken)`. Never returned to clients: it is the bearer credential. */
    tokenHash: v.string(),
    keyVersion: v.number(),
    /** Sealed new `workspaceKey` waiting for this device after a rotation. */
    pendingKey: v.optional(v.object({ keyVersion: v.number(), encryptedWorkspaceKey: v.string() })),
    telemetry: v.optional(telemetrySnapshotValidator),
    createdAt: v.number(),
    revokedAt: v.optional(v.number()),
  })
    .index("by_workspace", ["workspaceId"])
    .index("by_tokenHash", ["tokenHash"]),

  /**
   * Mesh Inbox. The server only ever sees ciphertext: there is deliberately no
   * plaintext column (title, preview, text) on this table. Cleartext metadata
   * is limited to routing fields the UI filters on.
   */
  inboxItems: defineTable({
    workspaceId: v.id("workspaces"),
    sourceDeviceId: v.id("devices"),
    keyVersion: v.number(),
    /** Unpadded base64url AES-256-GCM output (ciphertext + tag). */
    ciphertext: v.string(),
    /** Unpadded base64url 96-bit GCM IV. */
    nonce: v.string(),
    /** Length of `ciphertext` in characters, kept for quota accounting. */
    ciphertextSize: v.number(),
    kind: inboxKindValidator,
    /** Set by the client-side secret scanner; informational only. */
    hasSecretWarning: v.boolean(),
    projectTag: v.optional(v.string()),
    pinned: v.boolean(),
    /** Client-chosen idempotency key, unique per workspace. */
    clientItemId: v.optional(v.string()),
    expiresAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index("by_workspace_createdAt", ["workspaceId", "createdAt"])
    .index("by_workspace_clientItemId", ["workspaceId", "clientItemId"])
    .index("by_expiresAt", ["expiresAt"]),

  pairingSessions: defineTable({
    workspaceId: v.id("workspaces"),
    createdByDeviceId: v.id("devices"),
    codeHash: v.string(),
    status: pairingStatusValidator,
    failedAttempts: v.number(),
    pendingDevice: v.optional(pendingDeviceValidator),
    assignedRole: v.optional(roleValidator),
    encryptedWorkspaceKey: v.optional(v.string()),
    issuedTokenHash: v.optional(v.string()),
    /** Set by `ackClaim`; starts the 60s secret-retention countdown. */
    claimedAt: v.optional(v.number()),
    expiresAt: v.number(),
    createdAt: v.number(),
  })
    .index("by_codeHash", ["codeHash"])
    .index("by_workspace_status", ["workspaceId", "status"])
    // A wrong code cannot be tied to a workspace, so the lockout counts it
    // against every open session.
    .index("by_status", ["status"]),
});
