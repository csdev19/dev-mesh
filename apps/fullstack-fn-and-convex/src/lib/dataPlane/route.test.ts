import { deriveRoomId } from "@dev-mesh/application";
import { describe, expect, it } from "vitest";
import { makeSession, RELAY_URL, TS_URL } from "../../test/directoryFixtures";
import { chooseRoute, orderRoutes, resolveRoutes, routeSocketUrl, type AttachRoute } from "./route";

const NOW = 1_800_000_000_000;
const direct: AttachRoute = { kind: "tailscale_serve", url: TS_URL };
const relay: AttachRoute = { kind: "e2ee_relay", url: RELAY_URL };
const tsRow = makeSession({ id: "t", updatedAt: NOW });
const relayRow = makeSession({
  id: "r",
  tmuxName: "other",
  transport: "e2ee_relay",
  endpointUrl: RELAY_URL,
  updatedAt: NOW,
});

describe("resolveRoutes", () => {
  it("puts Route 1 first and finds the relay from the host's other rows", () => {
    expect(resolveRoutes({ session: tsRow, sessions: [tsRow, relayRow], now: NOW })).toEqual([
      direct,
      relay,
    ]);
  });

  it("returns only the session's own route when nothing else is known", () => {
    expect(resolveRoutes({ session: tsRow, sessions: [tsRow], now: NOW })).toEqual([direct]);
    expect(resolveRoutes({ session: relayRow, sessions: [relayRow], now: NOW })).toEqual([relay]);
  });

  it("falls back to the configured relay when the directory has none", () => {
    expect(
      resolveRoutes({
        session: tsRow,
        sessions: [tsRow],
        configuredRelayUrl: "wss://relay.example.org/base",
        now: NOW,
      }),
    ).toEqual([direct, { kind: "e2ee_relay", url: "wss://relay.example.org/base" }]);
  });

  it("ignores a stale relay row and an invalid configured relay", () => {
    const stale = { ...relayRow, updatedAt: NOW - 5 * 60_000 };
    expect(
      resolveRoutes({
        session: tsRow,
        sessions: [tsRow, stale],
        configuredRelayUrl: "ws://insecure.example.com/x",
        now: NOW,
      }),
    ).toEqual([direct]);
  });

  it("drops an endpoint that fails the client-side rules", () => {
    const bad = makeSession({ endpointUrl: "wss://evil.example.com/pty", updatedAt: NOW });
    expect(resolveRoutes({ session: bad, sessions: [bad], now: NOW })).toEqual([]);
  });

  it("derives a relay session's direct route from the same host's tailscale row", () => {
    expect(resolveRoutes({ session: relayRow, sessions: [relayRow, tsRow], now: NOW })).toEqual([
      direct,
      relay,
    ]);
  });
});

describe("route auto-selection", () => {
  it("chooses Tailscale when reachable or untried", () => {
    expect(chooseRoute([direct, relay])).toBe(direct);
    expect(chooseRoute([direct, relay], { tailscaleReachable: true })).toBe(direct);
  });

  it("falls back to the relay when Route 1 is unreachable, keeping Route 1 last", () => {
    expect(chooseRoute([direct, relay], { tailscaleReachable: false })).toBe(relay);
    expect(orderRoutes([direct, relay], { tailscaleReachable: false })).toEqual([relay, direct]);
  });

  it("uses Route 1 as the last resort when it is the only route", () => {
    expect(chooseRoute([direct], { tailscaleReachable: false })).toBe(direct);
  });

  it("returns null with no routes", () => {
    expect(chooseRoute([])).toBeNull();
  });
});

describe("routeSocketUrl", () => {
  it("adds the tmux session name to the tailscale pointer, replacing any published query", () => {
    expect(routeSocketUrl(direct, "x".repeat(22), "main")).toBe(`${TS_URL}?session=main`);
    expect(
      routeSocketUrl(
        { kind: "tailscale_serve", url: `${TS_URL}?session=evil` },
        "x".repeat(22),
        "main",
      ),
    ).toBe(`${TS_URL}?session=main`);
  });

  it("builds the relay URL from this browser's own room id with role=browser", async () => {
    const roomId = await deriveRoomId("A".repeat(43), "dev_host", "main", "pty");
    expect(routeSocketUrl(relay, roomId, "main")).toBe(
      `wss://relay.example.com/rooms-base/rooms/${roomId}?role=browser`,
    );
  });

  it("strips a published /rooms/<id> tail so a host cannot steer the room", async () => {
    const roomId = await deriveRoomId("A".repeat(43), "dev_host", "main", "pty");
    const url = routeSocketUrl(
      { kind: "e2ee_relay", url: "wss://relay.example.com/rooms/attackerroomid_attackerroomid" },
      roomId,
      "main",
    );
    expect(url).toContain(roomId);
    expect(url).not.toContain("attackerroomid");
    expect(url.endsWith("?role=browser")).toBe(true);
  });

  it("rejects a malformed room id", () => {
    expect(() => routeSocketUrl(relay, "short", "main")).toThrow(RangeError);
  });
});
