// Todo schemas
export {
  todoBaseSchema,
  createTodoSchema,
  updateTodoSchema,
  type TodoBase,
  type CreateTodo,
  type UpdateTodo,
} from "./todo";

// Pagination schemas
export {
  paginationQuerySchema,
  paginationMetaSchema,
  type PaginationQuery,
  type PaginationMeta,
} from "./pagination";

// Device schemas
export {
  Base64UrlSchema,
  Sha256HexSchema,
  DeviceRoleSchema,
  PlatformSchema,
  DeviceCapabilitySchema,
  DeviceSchema,
  CreateDeviceInputSchema,
  ConvexUrlSchema,
  LocalCredentialsSchema,
  isAllowedConvexUrl,
  isDeviceActive,
  type DeviceRole,
  type Platform,
  type DeviceCapability,
  type Device,
  type CreateDeviceInput,
  type LocalCredentials,
} from "./device";

// Pairing schemas
export {
  PairingStatusSchema,
  PairingCodeSchema,
  PairingCodeInputSchema,
  SasCodeSchema,
  PendingDeviceSchema,
  PairingInvitePayloadSchema,
  PAIRING_INVITE_VERSION,
  normalizePairingCode,
  type PairingStatus,
  type PairingCode,
  type PendingDevice,
  type PairingInvitePayload,
} from "./pairing";

// Inbox + telemetry schemas
export {
  InboxKindSchema,
  InboxPayloadSchema,
  InboxItemRecordSchema,
  TelemetrySnapshotSchema,
  MAX_INBOX_PAYLOAD_BYTES,
  type InboxKind,
  type InboxPayload,
  type InboxItemRecord,
  type TelemetrySnapshot,
} from "./inbox";
