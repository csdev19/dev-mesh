import { describe, expect, it } from "vitest";
import type { DeviceWithTelemetry, PresenceEntry } from "../control-plane/controlPlane";
import { makeDevice } from "../../test/actionFixtures";
import { makeSession, RELAY_URL } from "../../test/directoryFixtures";
import { DIRECTORY_STALE_AFTER_MS } from "./previews";
import { buildSessionGroups, GUEST_TERMINAL_MESSAGE } from "./sessions";

const NOW = 1_800_000_000_000;
const devices: DeviceWithTelemetry[] = [
  { device: makeDevice("dev_me", { role: "owner", name: "pixel" }) },
  { device: makeDevice("dev_host", { name: "goodspeed", signPublicKey: "host-key" }) },
  { device: makeDevice("dev_mini", { name: "mini" }) },
  { device: makeDevice("dev_old", { name: "old", revokedAt: 5 }) },
];
const presence: PresenceEntry[] = [
  { deviceId: "dev_host", online: true, lastDisconnected: 0 },
  { deviceId: "dev_mini", online: false, lastDisconnected: NOW - 60_000 },
];

const input = (over: Partial<Parameters<typeof buildSessionGroups>[0]> = {}) => ({
  sessions: [],
  devices,
  presence,
  self: { deviceId: "dev_me", role: "owner" as const },
  now: NOW,
  ...over,
});

describe("buildSessionGroups", () => {
  it("groups sessions by host, online hosts first, sessions by name", () => {
    const groups = buildSessionGroups(
      input({
        sessions: [
          makeSession({ id: "s1", deviceId: "dev_mini", tmuxName: "z", updatedAt: NOW - 1000 }),
          makeSession({ id: "s2", deviceId: "dev_host", tmuxName: "work", updatedAt: NOW - 1000 }),
          makeSession({ id: "s3", deviceId: "dev_host", tmuxName: "build", updatedAt: NOW - 1000 }),
        ],
      }),
    );
    expect(groups.map((g) => [g.hostName, g.online])).toEqual([
      ["goodspeed", true],
      ["mini", false],
    ]);
    expect(groups[0]!.sessions.map((s) => s.tmuxName)).toEqual(["build", "work"]);
    expect(groups[0]!.signPublicKey).toBe("host-key");
  });

  it("shows transport badge, windows and attached clients", () => {
    const [group] = buildSessionGroups(
      input({ sessions: [makeSession({ updatedAt: NOW - 1000, attachedClients: 3 })] }),
    );
    const row = group!.sessions[0]!;
    expect(row.transportLabel).toBe("Tailscale");
    expect(row.attachedClients).toBe(3);
    expect(row.windows).toBe(2);
  });

  it("drops a stale row with a ticking clock, even if the query still delivers it", () => {
    const session = makeSession({ updatedAt: NOW });
    expect(buildSessionGroups(input({ sessions: [session], now: NOW + 60_000 }))).toHaveLength(1);
    expect(
      buildSessionGroups(input({ sessions: [session], now: NOW + DIRECTORY_STALE_AFTER_MS - 1 })),
    ).toHaveLength(1);
    // Exactly at the cutoff the row is stale (updatedAt > now - 2min is required).
    expect(
      buildSessionGroups(input({ sessions: [session], now: NOW + DIRECTORY_STALE_AFTER_MS })),
    ).toEqual([]);
    expect(
      buildSessionGroups(input({ sessions: [session], now: NOW + DIRECTORY_STALE_AFTER_MS + 1 })),
    ).toEqual([]);
  });

  it("drops rows of revoked and unknown devices", () => {
    const groups = buildSessionGroups(
      input({
        sessions: [
          makeSession({ id: "a", deviceId: "dev_old", updatedAt: NOW }),
          makeSession({ id: "b", deviceId: "dev_ghost", updatedAt: NOW }),
        ],
      }),
    );
    expect(groups).toEqual([]);
  });

  it("lets an owner attach to an online host, with the route list", () => {
    const [group] = buildSessionGroups(
      input({
        sessions: [
          makeSession({ id: "a", updatedAt: NOW }),
          makeSession({
            id: "b",
            tmuxName: "other",
            transport: "e2ee_relay",
            endpointUrl: RELAY_URL,
            updatedAt: NOW,
          }),
        ],
      }),
    );
    const main = group!.sessions.find((s) => s.tmuxName === "main")!;
    expect(main.canAttach).toBe(true);
    expect(main.attachBlockedReason).toBeUndefined();
    expect(main.routes.map((r) => r.kind)).toEqual(["tailscale_serve", "e2ee_relay"]);
  });

  it("blocks attach on an offline host with a reason", () => {
    const [group] = buildSessionGroups(
      input({ sessions: [makeSession({ deviceId: "dev_mini", updatedAt: NOW })] }),
    );
    const row = group!.sessions[0]!;
    expect(row.canAttach).toBe(false);
    expect(row.attachBlockedReason).toBe("mini is offline.");
  });

  it("blocks attach when the published endpoint is invalid", () => {
    const [group] = buildSessionGroups(
      input({
        sessions: [makeSession({ endpointUrl: "wss://evil.example.com/x", updatedAt: NOW })],
      }),
    );
    expect(group!.sessions[0]!.canAttach).toBe(false);
    expect(group!.sessions[0]!.routes).toEqual([]);
  });

  it.each(["guest", "runner"] as const)("never allows attach for a %s", (role) => {
    const [group] = buildSessionGroups(
      input({ self: { deviceId: "dev_me", role }, sessions: [makeSession({ updatedAt: NOW })] }),
    );
    const row = group!.sessions[0]!;
    expect(row.canAttach).toBe(false);
    expect(row.attachBlockedReason).toBe(GUEST_TERMINAL_MESSAGE);
  });
});
