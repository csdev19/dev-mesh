import { describe, expect, it } from "vitest";
import {
  MAX_INBOX_PAGE,
  canManageItem,
  resolvePageSize,
  validateExpiry,
} from "../convex/lib/inboxRules";
import { decideTelemetry, type StoredTelemetry } from "../convex/lib/telemetryRules";

const base: StoredTelemetry = {
  cpuPct: 40,
  memPct: 50,
  gpuAvailable: false,
  activeRuns: 0,
  updatedAt: 1_000_000,
};

describe("decideTelemetry", () => {
  it("writes the first sample", () => {
    expect(decideTelemetry(undefined, base, false)).toBe("write");
  });
  it("throttles anything inside 25 s", () => {
    expect(
      decideTelemetry(base, { ...base, cpuPct: 99, updatedAt: base.updatedAt + 24_999 }, false),
    ).toBe("throttled");
  });
  it("skips a sub-5% change but writes at exactly 5%", () => {
    const at = base.updatedAt + 30_000;
    expect(decideTelemetry(base, { ...base, cpuPct: 44.9, updatedAt: at }, false)).toBe(
      "unchanged",
    );
    expect(decideTelemetry(base, { ...base, cpuPct: 45, updatedAt: at }, false)).toBe("write");
  });
  it("writes on a host change, a gpu change or a stale snapshot", () => {
    const at = base.updatedAt + 30_000;
    expect(decideTelemetry(base, { ...base, updatedAt: at }, true)).toBe("write");
    expect(decideTelemetry(base, { ...base, gpuAvailable: true, updatedAt: at }, false)).toBe(
      "write",
    );
    expect(decideTelemetry(base, { ...base, updatedAt: base.updatedAt + 120_000 }, false)).toBe(
      "write",
    );
  });
});

describe("inbox rules", () => {
  it("clamps the page size to 50 and rejects invalid sizes", () => {
    expect(resolvePageSize(undefined)).toBe(20);
    expect(resolvePageSize(500)).toBe(MAX_INBOX_PAGE);
    expect(() => resolvePageSize(0)).toThrow();
    expect(() => resolvePageSize(2.5)).toThrow();
  });
  it("bounds the expiry window", () => {
    expect(() => validateExpiry(1_000, 1_000)).toThrow();
    expect(() => validateExpiry(2_000, 1_000)).not.toThrow();
    expect(() => validateExpiry(1_000 + 31 * 86_400_000, 1_000)).toThrow();
  });
  it("lets the owner or the source device manage an item", () => {
    expect(canManageItem({ _id: "a", role: "owner" }, { sourceDeviceId: "b" })).toBe(true);
    expect(canManageItem({ _id: "b", role: "guest" }, { sourceDeviceId: "b" })).toBe(true);
    expect(canManageItem({ _id: "c", role: "runner" }, { sourceDeviceId: "b" })).toBe(false);
  });
});
