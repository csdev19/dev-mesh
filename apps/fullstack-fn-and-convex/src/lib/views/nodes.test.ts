import type { Device } from "@dev-mesh/domain/schemas";
import { describe, expect, it } from "vitest";
import type { DeviceWithTelemetry, PresenceEntry } from "../control-plane/controlPlane";
import {
  TELEMETRY_STALE_MS,
  buildNodeViews,
  canRevokeNode,
  clampPct,
  formatLastSeen,
  meterLevel,
} from "./nodes";

const NOW = 1_800_000_000_000;

function device(id: string, overrides: Partial<Device> = {}): Device {
  return {
    id,
    workspaceId: "ws_1",
    name: id,
    role: "runner",
    platform: "linux",
    capabilities: [],
    signPublicKey: "pub",
    keyVersion: 1,
    createdAt: 1,
    ...overrides,
  };
}

const presence = (deviceId: string, online: boolean, lastDisconnected = 0): PresenceEntry => ({
  deviceId,
  online,
  lastDisconnected,
});

describe("buildNodeViews", () => {
  it("orders this device, online peers, offline peers, then revoked", () => {
    const devices: DeviceWithTelemetry[] = [
      { device: device("zeta") },
      { device: device("old", { revokedAt: 5 }) },
      { device: device("alpha") },
      { device: device("me", { role: "owner", platform: "android" }) },
      { device: device("beta") },
    ];
    const views = buildNodeViews({
      devices,
      presence: [presence("zeta", true), presence("beta", false, NOW - 3_600_000)],
      selfDeviceId: "me",
      now: NOW,
    });
    expect(views.map((v) => `${v.id}:${v.status}`)).toEqual([
      "me:online",
      "zeta:online",
      "alpha:offline",
      "beta:offline",
      "old:revoked",
    ]);
  });

  it("counts this browser as online before its first heartbeat, but never a revoked one", () => {
    const [self] = buildNodeViews({
      devices: [{ device: device("me") }],
      presence: [],
      selfDeviceId: "me",
      now: NOW,
    });
    expect(self?.status).toBe("online");
    const [revoked] = buildNodeViews({
      devices: [{ device: device("me", { revokedAt: 1 }) }],
      presence: [presence("me", true)],
      selfDeviceId: "me",
      now: NOW,
    });
    expect(revoked?.status).toBe("revoked");
  });

  it("maps telemetry to clamped metrics and flags stale snapshots", () => {
    const fresh = {
      cpuPct: 140,
      memPct: -3,
      gpuAvailable: true,
      gpuUtilPct: 55,
      activeRuns: 2,
      updatedAt: NOW - 1000,
    };
    const stale = { ...fresh, updatedAt: NOW - TELEMETRY_STALE_MS - 1, gpuAvailable: false };
    const views = buildNodeViews({
      devices: [
        { device: device("a"), telemetry: fresh },
        { device: device("b"), telemetry: stale },
        { device: device("c") },
      ],
      presence: [],
      selfDeviceId: "x",
      now: NOW,
    });
    const byId = Object.fromEntries(views.map((v) => [v.id, v]));
    expect(byId.a?.metrics).toMatchObject({
      cpuPct: 100,
      memPct: 0,
      gpuPct: 55,
      stale: false,
      activeRuns: 2,
    });
    expect(byId.b?.metrics).toMatchObject({ gpuPct: null, gpuAvailable: false, stale: true });
    expect(byId.c?.metrics).toBeNull();
  });

  it("carries capabilities and the last-seen time of an offline device only", () => {
    const views = buildNodeViews({
      devices: [
        { device: device("a", { capabilities: ["gpu", "docker"] }) },
        { device: device("b") },
      ],
      presence: [presence("a", true, 10), presence("b", false, 20)],
      selfDeviceId: "x",
      now: NOW,
    });
    expect(views.find((v) => v.id === "a")).toMatchObject({
      capabilities: ["gpu", "docker"],
      lastSeenAt: undefined,
    });
    expect(views.find((v) => v.id === "b")?.lastSeenAt).toBe(20);
  });
});

describe("meters and labels", () => {
  it("picks a level by threshold", () => {
    expect(meterLevel(10)).toBe("ok");
    expect(meterLevel(70)).toBe("warn");
    expect(meterLevel(90)).toBe("high");
    expect(meterLevel(Number.NaN)).toBe("ok");
    expect(clampPct(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("formats last seen", () => {
    expect(formatLastSeen(NOW - 10_000, NOW)).toBe("just now");
    expect(formatLastSeen(NOW - 5 * 60_000, NOW)).toBe("5m ago");
    expect(formatLastSeen(NOW - 3 * 3_600_000, NOW)).toBe("3h ago");
    expect(formatLastSeen(NOW - 72 * 3_600_000, NOW)).toBe("3d ago");
  });
});

describe("canRevokeNode", () => {
  const [self, peer, gone] = buildNodeViews({
    devices: [
      { device: device("me", { role: "owner" }) },
      { device: device("peer") },
      { device: device("gone", { revokedAt: 1 }) },
    ],
    presence: [presence("peer", true)],
    selfDeviceId: "me",
    now: NOW,
  }) as [ReturnType<typeof buildNodeViews>[number], ...ReturnType<typeof buildNodeViews>];

  it("is owner-only, never for itself or a revoked device", () => {
    expect(canRevokeNode(peer!, "owner")).toBe(true);
    expect(canRevokeNode(peer!, "guest")).toBe(false);
    expect(canRevokeNode(peer!, "runner")).toBe(false);
    expect(canRevokeNode(self, "owner")).toBe(false);
    expect(canRevokeNode(gone!, "owner")).toBe(false);
  });
});
