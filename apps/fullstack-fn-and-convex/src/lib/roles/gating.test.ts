import { describe, expect, it } from "vitest";
import { can, canManageInboxItem, gate, type Capability } from "./gating";

const OWNER_ONLY: Capability[] = [
  "approvePairing",
  "revokeDevice",
  "rotateKey",
  "editActions",
  "triggerRun",
  "readRunOutput",
  "openTerminal",
];
const EVERYONE: Capability[] = [
  "viewNodes",
  "sendInbox",
  "copyInbox",
  "syncKey",
  "viewActions",
  "viewSessions",
  "viewPreviews",
];

describe("role matrix", () => {
  it("lets an owner do everything", () => {
    for (const capability of [...OWNER_ONLY, ...EVERYONE]) {
      expect(can("owner", capability)).toBe(true);
    }
  });

  it.each(["guest", "runner"] as const)(
    "%s can view nodes and actions and send or copy inbox items only",
    (role) => {
      for (const capability of EVERYONE) expect(can(role, capability)).toBe(true);
      for (const capability of OWNER_ONLY) expect(can(role, capability)).toBe(false);
    },
  );

  it("gate names the role and capability in an UNAUTHORIZED error", () => {
    expect(gate("owner", "revokeDevice")).toEqual({ data: null, error: null });
    const denied = gate("guest", "approvePairing");
    expect(denied.error).toMatchObject({ code: "UNAUTHORIZED" });
    expect(denied.error?.message).toContain("guest");
    expect(denied.error?.message).toContain("approvePairing");
  });
});

describe("canManageInboxItem", () => {
  it("allows the owner on any item", () => {
    expect(canManageInboxItem("owner", "me", "other")).toBe(true);
    expect(canManageInboxItem("owner", "me", undefined)).toBe(true);
  });

  it("allows a guest or runner on its own items only", () => {
    expect(canManageInboxItem("guest", "me", "me")).toBe(true);
    expect(canManageInboxItem("guest", "me", "other")).toBe(false);
    expect(canManageInboxItem("runner", "me", undefined)).toBe(false);
  });
});
