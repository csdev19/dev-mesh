import { describe, expect, it } from "vitest";
import {
  CreateDeviceInputSchema,
  DeviceRoleSchema,
  DeviceSchema,
  LocalCredentialsSchema,
  PAIRING_INVITE_VERSION,
  PairingCodeInputSchema,
  PairingCodeSchema,
  PairingInvitePayloadSchema,
  isAllowedConvexUrl,
  PairingStatusSchema,
  PendingDeviceSchema,
  PlatformSchema,
  isDeviceActive,
  normalizePairingCode,
} from "../src/schemas";
import { MESH_ERROR_CODES, createMeshError, isMeshError, isMeshErrorCode } from "../src/errors";
import { isFailure, isSuccess, type Result } from "../src/types";
import type { IPairingPort, MeshResult } from "../src/repositories";

const hash = "a".repeat(64);
const key = "dGVzdC1rZXktMzItYnl0ZXMtbG9uZy1lbm91Z2g";

const device = {
  id: "d1",
  workspaceId: "w1",
  name: "goodspeed",
  role: "owner",
  platform: "linux",
  capabilities: ["gpu", "docker"],
  signPublicKey: key,
  tokenHash: hash,
  keyVersion: 1,
  createdAt: 1_700_000_000_000,
};

describe("device schemas", () => {
  it("accepts exactly owner, runner and guest", () => {
    for (const role of ["owner", "runner", "guest"]) {
      expect(DeviceRoleSchema.safeParse(role).success).toBe(true);
    }
    expect(DeviceRoleSchema.safeParse("admin").success).toBe(false);
    expect(DeviceRoleSchema.safeParse("").success).toBe(false);
  });

  it("validates platforms", () => {
    expect(PlatformSchema.options).toEqual(["linux", "macos", "windows", "android", "ios", "web"]);
    expect(PlatformSchema.safeParse("freebsd").success).toBe(false);
  });

  it("parses a valid device and treats revokedAt as the revocation flag", () => {
    const parsed = DeviceSchema.parse(device);
    expect(isDeviceActive(parsed)).toBe(true);
    expect(isDeviceActive(DeviceSchema.parse({ ...device, revokedAt: 1 }))).toBe(false);
  });

  it("rejects malformed devices", () => {
    expect(DeviceSchema.safeParse({ ...device, tokenHash: "ABC" }).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, tokenHash: "A".repeat(64) }).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, signPublicKey: "has space" }).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, signPublicKey: "pad==" }).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, keyVersion: 0 }).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, keyVersion: 1.5 }).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, capabilities: ["quantum"] }).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, name: "   " }).success).toBe(false);
    expect(DeviceSchema.safeParse({ ...device, role: "root" }).success).toBe(false);
    const { id: _id, ...withoutId } = device;
    expect(DeviceSchema.safeParse(withoutId).success).toBe(false);
  });

  it("defaults capabilities and trims the name on create", () => {
    const input = CreateDeviceInputSchema.parse({
      name: "  mini  ",
      platform: "macos",
      signPublicKey: key,
    });
    expect(input.name).toBe("mini");
    expect(input.capabilities).toEqual([]);
  });

  it("validates local credentials and requires an http(s) convex URL", () => {
    const creds = {
      convexUrl: "https://happy-animal-123.convex.cloud",
      workspaceId: "w1",
      deviceId: "d1",
      role: "owner",
      deviceName: "goodspeed",
      deviceToken: key,
      signPublicKey: key,
      signPrivateKey: key,
      workspaceKey: key,
      keyVersion: 1,
    };
    expect(LocalCredentialsSchema.safeParse(creds).success).toBe(true);
    expect(LocalCredentialsSchema.safeParse({ ...creds, convexUrl: "ftp://x.y" }).success).toBe(
      false,
    );
    expect(LocalCredentialsSchema.safeParse({ ...creds, workspaceKey: "" }).success).toBe(false);
  });
});

describe("pairing schemas", () => {
  it("has the five session states", () => {
    expect(PairingStatusSchema.options).toEqual([
      "open",
      "pending",
      "approved",
      "cancelled",
      "expired",
    ]);
  });

  it("accepts only normalized XXXX-XXXX Crockford codes", () => {
    expect(PairingCodeSchema.safeParse("7QK2-9XMD").success).toBe(true);
    expect(PairingCodeSchema.safeParse("7qk2-9xmd").success).toBe(false);
    expect(PairingCodeSchema.safeParse("7QK29XMD").success).toBe(false);
    expect(PairingCodeSchema.safeParse("7QK2-9XM").success).toBe(false);
    expect(PairingCodeSchema.safeParse("7QK2-9XMDD").success).toBe(false);
    // I, L, O and U are not in the Crockford alphabet.
    for (const bad of ["I", "L", "O", "U"]) {
      expect(PairingCodeSchema.safeParse(`7QK2-9XM${bad}`).success).toBe(false);
    }
  });

  it("normalizes lenient user input", () => {
    expect(normalizePairingCode("7qk2 9xmd")).toBe("7QK2-9XMD");
    expect(normalizePairingCode("  7QK29XMD ")).toBe("7QK2-9XMD");
    expect(normalizePairingCode("oIl0-1111")).toBe("0110-1111");
    expect(normalizePairingCode("7QK2-9XM")).toBeNull();
    expect(normalizePairingCode("7QK2-9XMU")).toBeNull();
    expect(normalizePairingCode("")).toBeNull();
    expect(PairingCodeInputSchema.parse("7qk2-9xmd")).toBe("7QK2-9XMD");
    expect(PairingCodeInputSchema.safeParse("nope").success).toBe(false);
  });

  it("validates a pending device", () => {
    const pending = {
      name: "pixel-9-pro-xl",
      platform: "android",
      signPublicKey: key,
      exchangePublicKey: key,
    };
    expect(PendingDeviceSchema.parse(pending).capabilities).toEqual([]);
    expect(PendingDeviceSchema.safeParse({ ...pending, exchangePublicKey: "" }).success).toBe(
      false,
    );
  });

  it("validates the invite payload", () => {
    const invite = {
      convexUrl: "https://example.convex.cloud",
      code: "7QK2-9XMD",
      version: PAIRING_INVITE_VERSION,
    };
    expect(PairingInvitePayloadSchema.safeParse(invite).success).toBe(true);
    expect(
      PairingInvitePayloadSchema.safeParse({ ...invite, convexUrl: "http://127.0.0.1:3210" })
        .success,
    ).toBe(true);
    expect(
      PairingInvitePayloadSchema.safeParse({ ...invite, convexUrl: "http://localhost:3210" })
        .success,
    ).toBe(true);
    for (const convexUrl of [
      "http://mesh.example.convex.cloud",
      "http://192.168.1.5:3210",
      "http://localhost.evil.test",
      "http://127.0.0.1.evil.test",
      "http://user@evil.test",
      "ftp://mesh.example.convex.cloud",
    ]) {
      expect(PairingInvitePayloadSchema.safeParse({ ...invite, convexUrl }).success).toBe(false);
      expect(isAllowedConvexUrl(convexUrl)).toBe(false);
    }
    expect(
      PairingInvitePayloadSchema.safeParse({ ...invite, convexUrl: "not a url" }).success,
    ).toBe(false);
    expect(
      PairingInvitePayloadSchema.safeParse({ ...invite, convexUrl: "javascript:alert(1)" }).success,
    ).toBe(false);
    expect(PairingInvitePayloadSchema.safeParse({ ...invite, code: "7qk2-9xmd" }).success).toBe(
      false,
    );
    expect(PairingInvitePayloadSchema.safeParse({ ...invite, version: 2 }).success).toBe(false);
    expect(PairingInvitePayloadSchema.safeParse({ ...invite, version: undefined }).success).toBe(
      false,
    );
  });
});

describe("mesh errors", () => {
  it("lists the domain error codes", () => {
    expect([...MESH_ERROR_CODES]).toEqual([
      "UNAUTHORIZED",
      "PAIRING_CLOSED",
      "PAIRING_EXPIRED",
      "PAIRING_LOCKED",
      "INVALID_SIGNATURE",
      "DECRYPT_FAILED",
      "DEVICE_REVOKED",
      "SECRET_CONFIRMATION_REQUIRED",
    ]);
  });

  it("creates and recognizes errors", () => {
    const err = createMeshError("DEVICE_REVOKED");
    expect(err.code).toBe("DEVICE_REVOKED");
    expect(err.message.length).toBeGreaterThan(0);
    expect(createMeshError("UNAUTHORIZED", "custom").message).toBe("custom");
    expect(isMeshError(err)).toBe(true);
    expect(isMeshError({ code: "NOPE", message: "x" })).toBe(false);
    expect(isMeshError(null)).toBe(false);
    expect(isMeshError(new Error("x"))).toBe(false);
    expect(isMeshErrorCode("PAIRING_LOCKED")).toBe(true);
    expect(isMeshErrorCode(42)).toBe(false);
  });
});

describe("ports use the { data, error } Result shape", () => {
  it("lets a port fail with a MeshError", async () => {
    const closed: Pick<IPairingPort, "submitRequest"> = {
      submitRequest: async () => ({ data: null, error: createMeshError("PAIRING_CLOSED") }),
    };
    const result: Awaited<MeshResult<{ sessionId: string }>> = await closed.submitRequest({
      codeHash: hash,
      device: PendingDeviceSchema.parse({
        name: "x",
        platform: "web",
        signPublicKey: key,
        exchangePublicKey: key,
      }),
    });
    expect(isFailure(result as Result<unknown, unknown>)).toBe(true);
    expect(isSuccess(result as Result<unknown, unknown>)).toBe(false);
    expect(result.data).toBeNull();
    expect(result.error?.code).toBe("PAIRING_CLOSED");
  });
});
