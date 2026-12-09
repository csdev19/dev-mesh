import { z } from "zod";

/** Base64url (RFC 4648 section 5) without padding. Used for raw key material. */
export const Base64UrlSchema = z
  .string()
  .min(1)
  .regex(/^[A-Za-z0-9_-]+$/, "Expected unpadded base64url");

/** Hex-encoded SHA-256 digest (64 lowercase hex characters). */
export const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "Expected 64 lowercase hex chars");

/** Authorization tier of a device (ADR 0007, ADR 0009). */
export const DeviceRoleSchema = z.enum(["owner", "runner", "guest"]);
export type DeviceRole = z.infer<typeof DeviceRoleSchema>;

export const PlatformSchema = z.enum(["linux", "macos", "windows", "android", "ios", "web"]);
export type Platform = z.infer<typeof PlatformSchema>;

/** Declarative capability tags a device advertises. */
export const DeviceCapabilitySchema = z.enum(["gpu", "docker", "ollama", "tmux", "tailscale"]);
export type DeviceCapability = z.infer<typeof DeviceCapabilitySchema>;

const DeviceNameSchema = z.string().trim().min(1).max(64);
const CapabilitiesSchema = z.array(DeviceCapabilitySchema).max(16);

/** A linked computer, runner, or mobile browser (mirrors the Convex `devices` table). */
export const DeviceSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  name: DeviceNameSchema,
  role: DeviceRoleSchema,
  platform: PlatformSchema,
  arch: z.string().min(1).max(32).optional(),
  capabilities: CapabilitiesSchema,
  tailscaleHost: z.string().min(1).max(253).optional(),
  signPublicKey: Base64UrlSchema,
  /** X25519 public key; target of sealed `workspaceKey` deliveries on rotation. */
  exchangePublicKey: Base64UrlSchema.optional(),
  /** Server-side bearer hash; never returned to clients, so absent on adapter output. */
  tokenHash: Sha256HexSchema.optional(),
  keyVersion: z.number().int().positive(),
  createdAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().optional(),
});
export type Device = z.infer<typeof DeviceSchema>;

/** Fields a device supplies about itself when it is created or joins. */
export const CreateDeviceInputSchema = z.object({
  name: DeviceNameSchema,
  platform: PlatformSchema,
  arch: z.string().min(1).max(32).optional(),
  capabilities: CapabilitiesSchema.default([]),
  tailscaleHost: z.string().min(1).max(253).optional(),
  signPublicKey: Base64UrlSchema,
  exchangePublicKey: Base64UrlSchema.optional(),
});
export type CreateDeviceInput = z.infer<typeof CreateDeviceInputSchema>;

/** Contents of the local `~/.dev-mesh/credentials.json` (never sent to Convex). */
export const LocalCredentialsSchema = z.object({
  convexUrl: z.url({ protocol: /^https?$/ }),
  workspaceId: z.string().min(1),
  deviceId: z.string().min(1),
  role: DeviceRoleSchema,
  deviceName: DeviceNameSchema,
  deviceToken: Base64UrlSchema,
  signPublicKey: Base64UrlSchema,
  signPrivateKey: Base64UrlSchema,
  /** X25519 private key used to open sealed `workspaceKey` rotations. */
  exchangePrivateKey: Base64UrlSchema.optional(),
  workspaceKey: Base64UrlSchema,
  keyVersion: z.number().int().positive(),
});
export type LocalCredentials = z.infer<typeof LocalCredentialsSchema>;

/** True for a device that may authenticate: not revoked. */
export function isDeviceActive(device: Pick<Device, "revokedAt">): boolean {
  return device.revokedAt === undefined;
}
