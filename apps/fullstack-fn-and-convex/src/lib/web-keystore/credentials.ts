import { LocalCredentialsSchema, type LocalCredentials } from "@dev-mesh/domain/schemas";
import { z } from "zod";

/**
 * What a browser device keeps after pairing. It is the subset of
 * `LocalCredentials` the share target needs: no signing or exchange keys,
 * because the web client has no pairing flow yet (Stage 3 adds it) and a
 * `guest` web session only sends manually-confirmed inbox items.
 */
export const WebCredentialsSchema = LocalCredentialsSchema.pick({
  workspaceId: true,
  deviceId: true,
  deviceToken: true,
  workspaceKey: true,
  keyVersion: true,
  convexUrl: true,
});
export type WebCredentials = z.infer<typeof WebCredentialsSchema>;

/** Role and name a browser device presents; both are fixed until pairing exists. */
export const WEB_DEVICE_ROLE = "guest" as const;
export const WEB_DEVICE_NAME = "Web (PWA)";

/**
 * Widens {@link WebCredentials} to the `LocalCredentials` the application use
 * cases take. The signing key fields are empty placeholders: `sendInboxItem`
 * only reads the workspace id and key, the key version and the device token,
 * and never the signing material.
 */
export function toLocalCredentials(credentials: WebCredentials): LocalCredentials {
  return {
    ...credentials,
    role: WEB_DEVICE_ROLE,
    deviceName: WEB_DEVICE_NAME,
    signPublicKey: "unused",
    signPrivateKey: "unused",
  };
}
