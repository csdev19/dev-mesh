/**
 * Typed domain errors for the Dev Mesh control plane.
 *
 * These travel inside `Result<T, MeshError>` (`{ data, error }`) across the
 * port boundaries; they are plain data so they survive being serialized by
 * Convex (`ConvexError`) or the CLI.
 */

export const MESH_ERROR_CODES = [
  "UNAUTHORIZED",
  "PAIRING_CLOSED",
  "PAIRING_EXPIRED",
  "PAIRING_LOCKED",
  "INVALID_SIGNATURE",
  "DECRYPT_FAILED",
  "DEVICE_REVOKED",
  "SECRET_CONFIRMATION_REQUIRED",
] as const;

export type MeshErrorCode = (typeof MESH_ERROR_CODES)[number];

export interface MeshError {
  readonly code: MeshErrorCode;
  readonly message: string;
}

/** Default human-readable message per code. Never contains secrets. */
export const MESH_ERROR_MESSAGES: Readonly<Record<MeshErrorCode, string>> = {
  UNAUTHORIZED: "Missing or invalid device credentials, or the device role is not allowed.",
  PAIRING_CLOSED: "No pairing session is open for this code.",
  PAIRING_EXPIRED: "The pairing session expired.",
  PAIRING_LOCKED: "The pairing session was cancelled after too many failed attempts.",
  INVALID_SIGNATURE: "The signature could not be verified.",
  DECRYPT_FAILED: "The payload could not be decrypted or authenticated.",
  DEVICE_REVOKED: "This device was revoked from the workspace.",
  SECRET_CONFIRMATION_REQUIRED:
    "The text looks like it contains a secret; confirm explicitly to send it.",
};

export function createMeshError(code: MeshErrorCode, message?: string): MeshError {
  return { code, message: message ?? MESH_ERROR_MESSAGES[code] };
}

export function isMeshErrorCode(value: unknown): value is MeshErrorCode {
  return typeof value === "string" && (MESH_ERROR_CODES as readonly string[]).includes(value);
}

export function isMeshError(value: unknown): value is MeshError {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { code?: unknown; message?: unknown };
  return isMeshErrorCode(candidate.code) && typeof candidate.message === "string";
}
