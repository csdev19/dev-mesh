import type { InboxItemView } from "@dev-mesh/application";
import { describe, expect, it } from "vitest";
import type { PreviewCardView } from "./previews";
import { buildInboxRows, filterOptions, filterRows, formatTtl, ttlOf } from "./inbox";

const NOW = 1_800_000_000_000;
const self = { deviceId: "me", role: "guest" as const };
const names = new Map([
  ["me", "pixel"],
  ["gs", "goodspeed"],
]);

function readable(id: string, text: string, extra: Partial<InboxItemView> = {}): InboxItemView {
  return {
    id,
    kind: "note",
    keyVersion: 1,
    pinned: false,
    createdAt: NOW - 1000,
    expiresAt: NOW + 60_000,
    sourceDeviceId: "gs",
    readable: true,
    payload: { text },
    ...extra,
  } as InboxItemView;
}

describe("buildInboxRows", () => {
  it("flags a decrypted secret and keeps the full text for Copy", () => {
    const secret = `AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY`;
    const [row] = buildInboxRows({
      items: [readable("1", secret)],
      deviceNames: names,
      self,
      now: NOW,
    });
    expect(row).toMatchObject({ readable: true, hasSecret: true, text: secret });
    expect(row?.secretKinds.length).toBeGreaterThan(0);
  });

  it("does not flag ordinary text", () => {
    const [row] = buildInboxRows({
      items: [readable("1", "bun test --filter web")],
      deviceNames: names,
      self,
      now: NOW,
    });
    expect(row).toMatchObject({ hasSecret: false, secretKinds: [] });
  });

  it("shows an unreadable item as such, with a reason and no text", () => {
    const item = {
      id: "u",
      kind: "note",
      keyVersion: 1,
      pinned: false,
      createdAt: NOW,
      readable: false,
      reason: "unknown_key_version",
    } as InboxItemView;
    const [row] = buildInboxRows({ items: [item], deviceNames: names, self, now: NOW });
    expect(row).toMatchObject({ readable: false, text: undefined, hasSecret: false });
    expect(row?.unreadableMessage).toMatch(/key/);
  });

  it("truncates a long preview but keeps the whole text", () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const [row] = buildInboxRows({
      items: [readable("1", long)],
      deviceNames: names,
      self,
      now: NOW,
    });
    expect(row?.truncated).toBe(true);
    expect(row?.preview?.endsWith("…")).toBe(true);
    expect(row?.text).toBe(long);
  });

  it("resolves the source name, ownership and who may manage the item", () => {
    const rows = buildInboxRows({
      items: [readable("a", "x", { sourceDeviceId: "me" }), readable("b", "y")],
      deviceNames: names,
      self,
      now: NOW,
    });
    expect(rows.find((r) => r.id === "a")).toMatchObject({
      isMine: true,
      canManage: true,
      sourceName: "pixel",
    });
    expect(rows.find((r) => r.id === "b")).toMatchObject({
      isMine: false,
      canManage: false,
      sourceName: "goodspeed",
    });
    const asOwner = buildInboxRows({
      items: [readable("b", "y")],
      deviceNames: names,
      self: { deviceId: "me", role: "owner" },
      now: NOW,
    });
    expect(asOwner[0]?.canManage).toBe(true);
  });

  it("puts pinned items first and keeps the page order otherwise", () => {
    const rows = buildInboxRows({
      items: [readable("1", "a"), readable("2", "b", { pinned: true }), readable("3", "c")],
      deviceNames: names,
      self,
      now: NOW,
    });
    expect(rows.map((r) => r.id)).toEqual(["2", "1", "3"]);
  });
});

describe("ttl", () => {
  it("counts down and formats", () => {
    expect(formatTtl(0)).toBe("expired");
    expect(formatTtl(45_000)).toBe("45s");
    expect(formatTtl(65_000)).toBe("1m 05s");
    expect(formatTtl(2 * 3_600_000 + 5 * 60_000)).toBe("2h 05m");
    expect(formatTtl(3 * 86_400_000 + 4 * 3_600_000)).toBe("3d 4h");
  });

  it("has no countdown for a pinned item or one without expiry", () => {
    expect(ttlOf(NOW + 1000, true, NOW)).toBeNull();
    expect(ttlOf(undefined, false, NOW)).toBeNull();
    expect(ttlOf(NOW + 120_000, false, NOW)).toMatchObject({ expired: false, label: "2m 00s" });
    expect(ttlOf(NOW - 1, false, NOW)).toMatchObject({ expired: true, label: "expired" });
  });
});

describe("filters", () => {
  const rows = buildInboxRows({
    items: [
      readable("1", "https://example.com", { kind: "url" }),
      readable("2", "x", { kind: "command", pinned: true }),
      readable("3", "y", { kind: "command" }),
    ],
    deviceNames: names,
    self,
    now: NOW,
  });

  it("filters by kind, pinned and all", () => {
    expect(filterRows(rows, "all")).toHaveLength(3);
    expect(
      filterRows(rows, "command")
        .map((r) => r.id)
        .sort(),
    ).toEqual(["2", "3"]);
    expect(filterRows(rows, "pinned").map((r) => r.id)).toEqual(["2"]);
    expect(filterRows(rows, "diff")).toEqual([]);
  });

  it("offers only the filters that match something, with counts", () => {
    expect(filterOptions(rows)).toEqual([
      { filter: "all", label: "all", count: 3 },
      { filter: "pinned", label: "pinned", count: 1 },
      { filter: "url", label: "url", count: 1 },
      { filter: "command", label: "command", count: 2 },
    ]);
  });
});

describe("Open Preview on localhost_url items", () => {
  const card: PreviewCardView = {
    id: "p1",
    deviceId: "gs",
    hostName: "goodspeed",
    hostOnline: true,
    port: 3000,
    label: "app",
    projectTag: undefined,
    transport: "tailscale_serve",
    href: "https://goodspeed.tail1234.ts.net",
    linkHost: "goodspeed.tail1234.ts.net",
    href: "https://goodspeed.tail1234.ts.net",
    updatedAt: NOW,
    lastSeenLabel: "now",
  };
  const rowFor = (text: string, extra: Partial<InboxItemView> = {}, previews = [card]) =>
    buildInboxRows({
      items: [readable("1", text, { kind: "localhost_url", ...extra })],
      deviceNames: names,
      self,
      now: NOW,
      previews,
    })[0]!;

  it("links a localhost URL whose port a preview of the source host exposes", () => {
    expect(rowFor("http://localhost:3000/docs").previewHref).toBe(
      "https://goodspeed.tail1234.ts.net/docs",
    );
  });

  it("does not link another port, another host, or other kinds of item", () => {
    expect(rowFor("http://localhost:4000/").previewHref).toBeNull();
    expect(rowFor("http://localhost:3000/", { sourceDeviceId: "me" }).previewHref).toBeNull();
    expect(rowFor("http://localhost:3000/", { kind: "note" }).previewHref).toBeNull();
    expect(rowFor("http://localhost:3000/", {}, []).previewHref).toBeNull();
  });

  it("never links an unreadable item", () => {
    const [row] = buildInboxRows({
      items: [
        {
          id: "u",
          kind: "localhost_url",
          keyVersion: 1,
          pinned: false,
          createdAt: NOW,
          readable: false,
          reason: "unknown_key_version",
        } as InboxItemView,
      ],
      deviceNames: names,
      self,
      now: NOW,
      previews: [card],
    });
    expect(row?.previewHref).toBeNull();
  });
});
