import { describe, expect, it } from "vitest";
import { canScanQr, type BarcodeDetectorConstructor } from "./scanSupport";

const Detector = class {
  async detect() {
    return [];
  }
} as unknown as BarcodeDetectorConstructor;
const mediaDevices = { getUserMedia: async () => ({}) as MediaStream };

describe("canScanQr", () => {
  it("needs a detector, a camera API and a secure context", () => {
    expect(canScanQr({ BarcodeDetector: Detector, mediaDevices, isSecureContext: true })).toBe(
      true,
    );
  });

  it("falls back to the typed code without BarcodeDetector", () => {
    expect(canScanQr({ mediaDevices, isSecureContext: true })).toBe(false);
  });

  it("falls back without a camera API", () => {
    expect(canScanQr({ BarcodeDetector: Detector, isSecureContext: true })).toBe(false);
  });

  it("falls back on an insecure page", () => {
    expect(canScanQr({ BarcodeDetector: Detector, mediaDevices, isSecureContext: false })).toBe(
      false,
    );
  });

  it("reports false outside a browser", () => {
    expect(canScanQr({})).toBe(false);
  });
});
