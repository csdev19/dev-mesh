import { describe, expect, it } from "vitest";
import { MeshFailure } from "../convex/lib/errors";
import { isSha256Hex, requireSasCode, validateDeviceInfo } from "../convex/lib/validation";

const info = { name: " box ", capabilities: ["gpu"], signPublicKey: "abc_-123" };

describe("validation", () => {
  it("recognises lowercase hex sha-256 only", () => {
    expect(isSha256Hex("a".repeat(64))).toBe(true);
    expect(isSha256Hex("A".repeat(64))).toBe(false);
    expect(isSha256Hex("a".repeat(63))).toBe(false);
  });

  it("normalizes valid device info and rejects bad fields", () => {
    expect(validateDeviceInfo(info).name).toBe("box");
    const bad = [
      { ...info, name: "  " },
      { ...info, name: "x".repeat(65) },
      { ...info, signPublicKey: "has space" },
      { ...info, exchangePublicKey: "pad==" },
      { ...info, capabilities: Array.from({ length: 17 }, () => "gpu") },
    ];
    for (const value of bad) expect(() => validateDeviceInfo(value)).toThrow(MeshFailure);
  });

  it("requires a 4-digit SAS", () => {
    expect(() => requireSasCode("0123")).not.toThrow();
    expect(() => requireSasCode("123")).toThrow(MeshFailure);
    expect(() => requireSasCode("12a4")).toThrow(MeshFailure);
  });
});
