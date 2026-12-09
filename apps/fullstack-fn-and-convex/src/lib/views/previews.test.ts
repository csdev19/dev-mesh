import { describe, expect, it } from "vitest";
import type { DeviceWithTelemetry, PresenceEntry } from "../control-plane/controlPlane";
import { makeDevice } from "../../test/actionFixtures";
import { makePreview } from "../../test/directoryFixtures";
import { safePreviewUrl, validateSessionEndpoint } from "./endpoints";
import {
  buildPreviewCards,
  localhostRefOf,
  matchPreviewHref,
  type PreviewCardView,
} from "./previews";

const NOW = 1_800_000_000_000;
const devices: DeviceWithTelemetry[] = [
  { device: makeDevice("dev_host", { name: "goodspeed" }) },
  { device: makeDevice("dev_mini", { name: "mini" }) },
  { device: makeDevice("dev_old", { name: "old", revokedAt: 5 }) },
];
const presence: PresenceEntry[] = [{ deviceId: "dev_host", online: true, lastDisconnected: 0 }];

describe("URL validation", () => {
  it.each([
    "https://goodspeed.tail1234.ts.net",
    "https://goodspeed.tail1234.ts.net/app",
    "https://goodspeed.tail1234.ts.net:8443/app",
  ])("accepts the tailscale https URL %s", (url) => {
    expect(safePreviewUrl(url, "tailscale_serve")).toBe(url);
  });

  it.each([
    "javascript:alert(1)",
    "http://goodspeed.tail1234.ts.net",
    "data:text/html,hi",
    "https://evil.example.com",
    "https://user:pw@goodspeed.tail1234.ts.net",
    "https://goodspeed.tail1234.ts.net/?x=1",
    "https://goodspeed.tail1234.ts.net/#x",
    "https://goodspeed.tail1234.ts.net/a b",
    "https://goodspeed.tail1234.ts.net/%2e%2e",
    "https://goodspeed.tail1234.ts.net/../x",
    "//goodspeed.tail1234.ts.net",
    "",
  ])("rejects %j", (url) => {
    expect(safePreviewUrl(url, "tailscale_serve")).toBeNull();
  });

  it("requires a non-root plain path on a public host for a relay pointer", () => {
    expect(validateSessionEndpoint("wss://relay.example.com/base", "e2ee_relay")).not.toBeNull();
    expect(validateSessionEndpoint("wss://relay.example.com/", "e2ee_relay")).toBeNull();
    expect(validateSessionEndpoint("wss://10.0.0.1/base", "e2ee_relay")).toBeNull();
    expect(validateSessionEndpoint("wss://localhost/base", "e2ee_relay")).toBeNull();
    expect(validateSessionEndpoint("ws://relay.example.com/base", "e2ee_relay")).toBeNull();
  });

  it.each([
    "wss://127.0.0.1/base",
    "wss://192.168.1.10/base",
    "wss://2130706433/base",
    "wss://0x7f.1/base",
    "wss://[::1]/base",
    "wss://[fd00::1]/base",
    "wss://localhost./base",
    "wss://relay/base",
    "wss://relay.internal/base",
    "wss://nas.lan/base",
    "wss://nas.home.arpa/base",
    "wss://relay.example.com./base",
    "wss://user:pw@relay.example.com/base",
    "wss://relay.example.com/base?token=1",
    "wss://relay.example.com/base#x",
    "wss://rel_ay.example.com/base",
    "https://relay.example.com/base",
  ])("rejects the relay endpoint %s", (url) => {
    expect(validateSessionEndpoint(url, "e2ee_relay")).toBeNull();
  });

  it.each([
    "wss://goodspeed/mesh-pty",
    "wss://goodspeed.local/mesh-pty",
    "wss://100.64.0.5/mesh-pty",
    "wss://localhost/mesh-pty",
    "wss://ts.net/mesh-pty",
    "wss://.ts.net/mesh-pty",
    "wss://a..tail1234.ts.net/mesh-pty",
    "wss://goodspeed.tail1234.ts.net./mesh-pty",
    "wss://goodspeed.tail1234.ts.net.evil.com/mesh-pty",
    "ws://goodspeed.tail1234.ts.net/mesh-pty",
  ])("rejects the tailscale endpoint %s", (url) => {
    expect(validateSessionEndpoint(url, "tailscale_serve")).toBeNull();
  });

  it("accepts a public relay with a port and punycode labels", () => {
    expect(
      validateSessionEndpoint("wss://relay.example.com:8443/base", "e2ee_relay"),
    ).not.toBeNull();
    expect(
      validateSessionEndpoint("wss://xn--relay-9na.example.com/base", "e2ee_relay"),
    ).not.toBeNull();
  });

  it("only accepts wss for session endpoints and https for previews", () => {
    expect(
      validateSessionEndpoint("https://goodspeed.tail1234.ts.net/p", "tailscale_serve"),
    ).toBeNull();
    expect(safePreviewUrl("wss://goodspeed.tail1234.ts.net/p", "tailscale_serve")).toBeNull();
  });
});

describe("buildPreviewCards", () => {
  it("keeps active, fresh previews of live devices, online hosts first", () => {
    const cards = buildPreviewCards({
      previews: [
        makePreview({ id: "a", deviceId: "dev_mini", localPort: 80, updatedAt: NOW }),
        makePreview({ id: "b", deviceId: "dev_host", localPort: 9000, updatedAt: NOW }),
        makePreview({ id: "c", deviceId: "dev_host", localPort: 3000, updatedAt: NOW }),
        makePreview({ id: "d", active: false, updatedAt: NOW }),
        makePreview({ id: "e", updatedAt: NOW - 3 * 60_000 }),
        makePreview({ id: "f", deviceId: "dev_old", updatedAt: NOW }),
        makePreview({ id: "g", deviceId: "dev_ghost", updatedAt: NOW }),
      ],
      devices,
      presence,
      now: NOW + 1000,
    });
    expect(cards.map((c) => c.id)).toEqual(["c", "b", "a"]);
    expect(cards[0]).toMatchObject({ hostName: "goodspeed", hostOnline: true, port: 3000 });
  });

  it("lists a card with a hostile URL but gives it no href", () => {
    const [card] = buildPreviewCards({
      previews: [makePreview({ httpsUrl: "javascript:alert(1)", updatedAt: NOW })],
      devices,
      presence,
      now: NOW,
    });
    expect(card!.href).toBeNull();
  });

  it("drops a stale preview with the clock, not only the query", () => {
    const previews = [makePreview({ updatedAt: NOW })];
    expect(buildPreviewCards({ previews, devices, presence, now: NOW + 119_000 })).toHaveLength(1);
    expect(buildPreviewCards({ previews, devices, presence, now: NOW + 121_000 })).toHaveLength(0);
  });
});

describe("localhostRefOf", () => {
  it("reads port and path", () => {
    expect(localhostRefOf("http://localhost:3000/app?x=1")).toEqual({
      port: 3000,
      path: "/app?x=1",
    });
  });
  it("has no port without an explicit one or for garbage", () => {
    expect(localhostRefOf("http://localhost/app").port).toBeUndefined();
    expect(localhostRefOf("not a url").port).toBeUndefined();
    expect(localhostRefOf("http://localhost:99999/").port).toBeUndefined();
  });
});

describe("matchPreviewHref (Open Preview on localhost_url items)", () => {
  const card = (over: Partial<PreviewCardView> = {}): PreviewCardView => ({
    id: "pre_1",
    deviceId: "dev_host",
    hostName: "goodspeed",
    hostOnline: true,
    port: 3000,
    label: "app",
    projectTag: undefined,
    transport: "tailscale_serve",
    transportLabel: "Tailscale",
    href: "https://goodspeed.tail1234.ts.net",
    linkHost: "goodspeed.tail1234.ts.net",
    updatedAt: NOW,
    lastSeenLabel: "now",
    ...over,
  });

  it("matches the port on the item's own host and keeps the path on the same origin", () => {
    expect(
      matchPreviewHref(
        { port: 3000, path: "/docs?a=1", sourceDeviceId: "dev_host", sourceHost: undefined },
        [card()],
      ),
    ).toBe("https://goodspeed.tail1234.ts.net/docs?a=1");
  });

  it("does not link the same port exposed by a different host", () => {
    expect(
      matchPreviewHref(
        { port: 3000, path: "/", sourceDeviceId: "dev_mini", sourceHost: undefined },
        [card()],
      ),
    ).toBeNull();
  });

  it("falls back to the host name when the item has no device id", () => {
    const item = { port: 3000, path: "/", sourceDeviceId: undefined, sourceHost: "GoodSpeed" };
    expect(matchPreviewHref(item, [card()])).toBe("https://goodspeed.tail1234.ts.net/");
    expect(matchPreviewHref({ ...item, sourceHost: "other" }, [card()])).toBeNull();
    expect(matchPreviewHref({ ...item, sourceHost: undefined }, [card()])).toBeNull();
  });

  it("needs a port match and a valid link", () => {
    const item = { port: 4000, path: "/", sourceDeviceId: "dev_host", sourceHost: undefined };
    expect(matchPreviewHref(item, [card()])).toBeNull();
    expect(matchPreviewHref({ ...item, port: undefined }, [card()])).toBeNull();
    expect(matchPreviewHref({ ...item, port: 3000 }, [card({ href: null })])).toBeNull();
  });

  it("never lets a path escape the preview origin", () => {
    const item = { port: 3000, sourceDeviceId: "dev_host", sourceHost: undefined };
    expect(matchPreviewHref({ ...item, path: "//evil.com/x" }, [card()])).toBe(
      "https://goodspeed.tail1234.ts.net",
    );
  });
});
