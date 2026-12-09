import { MeshFailure } from "./errors";

/** Pure input checks shared by the Convex functions (and unit-tested without a backend). */

const SHA256_HEX = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const SAS_CODE = /^\d{4}$/;

export const MAX_DEVICE_NAME = 64;
export const MAX_CAPABILITIES = 16;
export const MAX_CAPABILITY_LENGTH = 32;
export const MAX_KEY_LENGTH = 256;
/** Upper bound for a sealed bundle (key + device token + serialization overhead). */
export const MAX_SEALED_LENGTH = 8192;

export function isSha256Hex(value: string): boolean {
  return SHA256_HEX.test(value);
}

export function isBase64Url(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength && BASE64URL.test(value);
}

export function requireSha256Hex(value: string, field: string): void {
  if (!isSha256Hex(value)) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `${field} must be a 64-character lowercase hex SHA-256.`,
    );
  }
}

export function requireBase64Url(value: string, field: string, maxLength: number): void {
  if (!isBase64Url(value, maxLength)) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `${field} must be unpadded base64url (max ${maxLength} chars).`,
    );
  }
}

export interface DeviceInfoInput {
  name: string;
  arch?: string | undefined;
  capabilities: string[];
  tailscaleHost?: string | undefined;
  signPublicKey: string;
  exchangePublicKey?: string | undefined;
}

/** Validates the self-reported fields of a device and returns a normalized copy. */
export function validateDeviceInfo<T extends DeviceInfoInput>(input: T): T {
  const name = input.name.trim();
  if (name.length === 0 || name.length > MAX_DEVICE_NAME) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `Device name must be 1-${MAX_DEVICE_NAME} characters.`,
    );
  }
  if (input.arch !== undefined && (input.arch.length === 0 || input.arch.length > 32)) {
    throw new MeshFailure("INVALID_ARGUMENT", "arch must be 1-32 characters.");
  }
  if (input.capabilities.length > MAX_CAPABILITIES) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `At most ${MAX_CAPABILITIES} capabilities are allowed.`,
    );
  }
  for (const capability of input.capabilities) {
    if (capability.length === 0 || capability.length > MAX_CAPABILITY_LENGTH) {
      throw new MeshFailure("INVALID_ARGUMENT", "Each capability must be 1-32 characters.");
    }
  }
  if (
    input.tailscaleHost !== undefined &&
    (input.tailscaleHost.length === 0 || input.tailscaleHost.length > 253)
  ) {
    throw new MeshFailure("INVALID_ARGUMENT", "tailscaleHost must be 1-253 characters.");
  }
  requireBase64Url(input.signPublicKey, "signPublicKey", MAX_KEY_LENGTH);
  if (input.exchangePublicKey !== undefined) {
    requireBase64Url(input.exchangePublicKey, "exchangePublicKey", MAX_KEY_LENGTH);
  }
  return { ...input, name };
}

export function requireSasCode(value: string): void {
  if (!SAS_CODE.test(value)) {
    throw new MeshFailure("INVALID_ARGUMENT", "sasCode must be exactly 4 digits.");
  }
}

/** The server never parses a sealed bundle; it only bounds its size. */
export function requireSealed(value: string, field: string): void {
  if (value.length === 0 || value.length > MAX_SEALED_LENGTH) {
    throw new MeshFailure(
      "INVALID_ARGUMENT",
      `${field} must be 1-${MAX_SEALED_LENGTH} characters.`,
    );
  }
}

export function requireKeyVersion(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new MeshFailure("INVALID_ARGUMENT", "keyVersion must be a positive integer.");
  }
}
