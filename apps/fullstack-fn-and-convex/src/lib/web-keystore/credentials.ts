import { LocalCredentialsSchema, type LocalCredentials } from "@dev-mesh/domain/schemas";
import { z } from "zod";

/** Version of the record this module writes. Stage 2 wrote an unversioned record. */
export const STORED_SCHEMA_VERSION = 2;

/** Name a browser device presents until the person names it at pairing. */
export const WEB_DEVICE_NAME = "Web (PWA)";

const SIGNING_FIELDS_REQUIRED_MESSAGE = "A non-guest device must hold its signing key pair.";

// Same fields as the CLI's `credentials.json`. The signing pair is optional only so that a
// Stage 2 guest record, which never had one, can be migrated; `refineSigning` requires it for
// every role that signs something (owner approvals and rotations, runner results).
const credentialFields = LocalCredentialsSchema.partial({
  signPublicKey: true,
  signPrivateKey: true,
});

const refineSigning = (value: {
  role: string;
  signPublicKey?: string | undefined;
  signPrivateKey?: string | undefined;
}) =>
  value.role === "guest" ||
  (value.signPublicKey !== undefined && value.signPrivateKey !== undefined);

/** What a browser device keeps after pairing: the CLI's credentials, role and signing key included. */
export const WebCredentialsSchema = credentialFields.refine(refineSigning, {
  message: SIGNING_FIELDS_REQUIRED_MESSAGE,
});
export type WebCredentials = z.infer<typeof WebCredentialsSchema>;

/** The persisted shape: {@link WebCredentials} plus the record version. */
export const StoredCredentialsSchema = credentialFields
  .extend({ schemaVersion: z.literal(STORED_SCHEMA_VERSION) })
  .refine(refineSigning, { message: SIGNING_FIELDS_REQUIRED_MESSAGE });

/** The Stage 2 record: a guest with no role, name or signing material. */
export const LegacyWebCredentialsSchema = LocalCredentialsSchema.pick({
  workspaceId: true,
  deviceId: true,
  deviceToken: true,
  workspaceKey: true,
  keyVersion: true,
  convexUrl: true,
});

/**
 * Turns whatever is stored into current credentials, or `null` when it is
 * neither a current nor a Stage 2 record. Pure: the caller decides whether to
 * write the upgraded record back.
 */
export function migrateStoredRecord(raw: unknown): WebCredentials | null {
  const current = StoredCredentialsSchema.safeParse(raw);
  if (current.success) {
    const { schemaVersion: _version, ...credentials } = current.data;
    return credentials;
  }
  const legacy = LegacyWebCredentialsSchema.safeParse(raw);
  if (legacy.success) {
    // Stage 2 had no pairing flow, so such a record can only be a guest.
    return { ...legacy.data, role: "guest", deviceName: WEB_DEVICE_NAME };
  }
  return null;
}

/** True when {@link migrateStoredRecord} would have to upgrade `raw`. */
export function isLegacyRecord(raw: unknown): boolean {
  return !StoredCredentialsSchema.safeParse(raw).success && migrateStoredRecord(raw) !== null;
}

/**
 * Widens {@link WebCredentials} to the `LocalCredentials` the application use
 * cases take. A migrated guest has no signing key; the placeholders are safe
 * because only owner and runner operations read it, and those refuse a guest.
 */
export function toLocalCredentials(credentials: WebCredentials): LocalCredentials {
  return {
    ...credentials,
    signPublicKey: credentials.signPublicKey ?? "unused",
    signPrivateKey: credentials.signPrivateKey ?? "unused",
  };
}
