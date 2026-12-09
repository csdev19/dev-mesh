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

/** How a browser reaches a host's data plane (ADR 0006). */
export const directoryTransportValidator = v.union(
  v.literal("tailscale_serve"),
  v.literal("e2ee_relay"),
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

export const actionApprovalStatusValidator = v.union(
  v.literal("approved"),
  v.literal("pending_approval"),
  v.literal("rejected"),
);

export const actionRunStatusValidator = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("succeeded"),
  v.literal("failed"),
  v.literal("rejected"),
  v.literal("timed_out"),
);

export const actionRunFinalStatusValidator = v.union(
  v.literal("succeeded"),
  v.literal("failed"),
  v.literal("rejected"),
  v.literal("timed_out"),
);

/** One regex-validated action parameter (mirrors the domain `ActionParam`). */
export const actionParamValidator = v.object({
  name: v.string(),
  pattern: v.string(),
  required: v.boolean(),
  defaultValue: v.optional(v.string()),
  maxLength: v.optional(v.number()),
  allowLeadingDash: v.optional(v.boolean()),
});

export const actionPresetValidator = v.object({
  name: v.string(),
  params: v.record(v.string(), v.string()),
});

/** The host-approvable part of an action: exactly what `versionHash` covers. */
export const actionSpecFields = {
  executable: v.string(),
  argsTemplate: v.array(v.string()),
  paramsSchema: v.array(actionParamValidator),
  cwd: v.string(),
  timeoutMs: v.number(),
};

/** An action as a host declares it (everything but who approved it). */
export const actionDefinitionValidator = v.object({
  ...actionSpecFields,
  slug: v.string(),
  label: v.string(),
  description: v.optional(v.string()),
  projectTag: v.optional(v.string()),
  presets: v.optional(v.array(actionPresetValidator)),
});

export const pendingDeviceValidator = v.object({
  ...deviceInfoFields,
  exchangePublicKey: v.string(),
});

export default defineSchema({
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

  /**
   * Synchronized action catalog (ADR 0009). Nothing here is secret: definitions
   * and presets are plaintext metadata by design, because the owner UI edits
   * them and the host approves them by hash. Only the host's local copy is
   * authoritative for execution.
   */
  actions: defineTable({
    workspaceId: v.id("workspaces"),
    targetDeviceId: v.id("devices"),
    ...actionSpecFields,
    slug: v.string(),
    label: v.string(),
    description: v.optional(v.string()),
    projectTag: v.optional(v.string()),
    /** Not covered by `versionHash`: changing a preset never needs approval. */
    presets: v.array(actionPresetValidator),
    approvalStatus: actionApprovalStatusValidator,
    versionHash: v.string(),
    proposedByDeviceId: v.id("devices"),
    proposerSignature: v.optional(v.string()),
    proposedAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_workspace_target", ["workspaceId", "targetDeviceId"])
    .index("by_workspace_slug", ["workspaceId", "targetDeviceId", "slug"]),

  /**
   * Signed run requests plus the lifecycle the target runner reports. `params`
   * are plaintext metadata (they are part of the signed payload and the runner
   * needs them verbatim); only `outputCiphertext` is end-to-end encrypted.
   */
  actionRuns: defineTable({
    /** Client-generated before signing; unique per workspace. */
    runId: v.string(),
    workspaceId: v.id("workspaces"),
    actionId: v.id("actions"),
    actionVersionHash: v.string(),
    targetDeviceId: v.id("devices"),
    issuerDeviceId: v.id("devices"),
    params: v.record(v.string(), v.string()),
    cwd: v.string(),
    issuedAt: v.number(),
    nonce: v.string(),
    expiresAt: v.number(),
    /** Ed25519 over the `action-run/v1` body; the runner re-verifies it. */
    signature: v.string(),
    status: actionRunStatusValidator,
    exitCode: v.optional(v.number()),
    rejectionReason: v.optional(v.string()),
    /** base64url AES-256-GCM tail of stdout+stderr, at most 24 KB of base64. */
    outputCiphertext: v.optional(v.string()),
    outputNonce: v.optional(v.string()),
    outputKeyVersion: v.optional(v.number()),
    startedAt: v.optional(v.number()),
    finishedAt: v.optional(v.number()),
  })
    .index("by_target_status", ["targetDeviceId", "status"])
    .index("by_workspace_issuedAt", ["workspaceId", "issuedAt"])
    .index("by_target_issuedAt", ["targetDeviceId", "issuedAt"])
    .index("by_workspace_runId", ["workspaceId", "runId"])
    .index("by_workspace_nonce", ["workspaceId", "nonce"]),
  /**
   * Data-plane directory (ADR 0006): which tmux sessions a host exposes and
   * where to reach them. METADATA POINTERS ONLY: no PTY byte ever enters
   * Convex. Rows are written by the owning host alone (`sessions.replaceForDevice`).
   */
  sessions: defineTable({
    workspaceId: v.id("workspaces"),
    deviceId: v.id("devices"),
    tmuxName: v.string(),
    windows: v.number(),
    attachedClients: v.number(),
    transport: directoryTransportValidator,
    /** `wss://` pointer; never carries credentials or a query string. */
    endpointUrl: v.string(),
    updatedAt: v.number(),
  })
    .index("by_workspace_device", ["workspaceId", "deviceId"])
    .index("by_workspace_updatedAt", ["workspaceId", "updatedAt"]),

  /**
   * Exposed local web previews (ADR 0006). Same rules as `sessions`: pointers
   * only, no HTTP body, written by the owning host alone.
   */
  previews: defineTable({
    workspaceId: v.id("workspaces"),
    deviceId: v.id("devices"),
    localPort: v.number(),
    /** Untrusted display text, length-capped and free of control/bidi characters. */
    label: v.string(),
    projectTag: v.optional(v.string()),
    transport: directoryTransportValidator,
    httpsUrl: v.string(),
    active: v.boolean(),
    updatedAt: v.number(),
  })
    .index("by_workspace_device", ["workspaceId", "deviceId"])
    .index("by_workspace_updatedAt", ["workspaceId", "updatedAt"]),
});
