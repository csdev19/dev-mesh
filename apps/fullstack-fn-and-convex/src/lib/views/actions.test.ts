import { describe, expect, it } from "vitest";
import type { DeviceWithTelemetry, PresenceEntry } from "../control-plane/controlPlane";
import { makeAction, makeDevice, makeRun } from "../../test/actionFixtures";
import {
  OWNER_ONLY_REASON,
  RUN_STATUS_VIEW,
  buildActionGroups,
  editAvailability,
  formatDuration,
  runAvailability,
} from "./actions";

const NOW = 1_800_000_000_000;
const devices: DeviceWithTelemetry[] = [
  { device: makeDevice("dev_me", { role: "owner", name: "pixel" }) },
  { device: makeDevice("dev_host", { name: "goodspeed" }) },
  { device: makeDevice("dev_mini", { name: "mini" }) },
  { device: makeDevice("dev_old", { name: "old", revokedAt: 5 }) },
];
const presence: PresenceEntry[] = [
  { deviceId: "dev_host", online: true, lastDisconnected: 0 },
  { deviceId: "dev_mini", online: false, lastDisconnected: NOW - 60_000 },
];

const input = (over: Partial<Parameters<typeof buildActionGroups>[0]> = {}) => ({
  actions: [],
  devices,
  presence,
  runs: [],
  self: { deviceId: "dev_me", role: "owner" as const },
  now: NOW,
  ...over,
});

describe("buildActionGroups", () => {
  it("groups actions by host in node order and carries presence", async () => {
    const groups = buildActionGroups(
      input({
        actions: [
          await makeAction({ id: "a1", slug: "b-two", label: "Bravo", targetDeviceId: "dev_mini" }),
          await makeAction({ id: "a2", slug: "a-one", label: "Alpha", targetDeviceId: "dev_host" }),
          await makeAction({
            id: "a3",
            slug: "c-three",
            label: "Charlie",
            targetDeviceId: "dev_host",
          }),
        ],
      }),
    );
    expect(groups.map((g) => [g.name, g.status])).toEqual([
      ["goodspeed", "online"],
      ["mini", "offline"],
    ]);
    expect(groups[0]!.actions.map((a) => a.label)).toEqual(["Alpha", "Charlie"]);
  });

  it("omits hosts without actions and keeps a row whose device record is gone, never runnable", async () => {
    const groups = buildActionGroups(
      input({ actions: [await makeAction({ id: "a9", targetDeviceId: "dev_ghost" })] }),
    );
    expect(groups.map((g) => g.name)).toEqual(["Unknown host"]);
    expect(groups[0]!.actions[0]!.run.allowed).toBe(false);
  });

  it("shows the approval state of each action", async () => {
    const [group] = buildActionGroups(
      input({
        actions: [
          await makeAction({ id: "a1", slug: "ok", label: "A" }),
          await makeAction({
            id: "a2",
            slug: "wait",
            label: "B",
            approvalStatus: "pending_approval",
          }),
          await makeAction({ id: "a3", slug: "no", label: "C", approvalStatus: "rejected" }),
        ],
      }),
    );
    expect(group!.actions.map((a) => [a.label, a.approval.label, a.approval.tone])).toEqual([
      ["A", "approved", "ok"],
      ["B", "pending approval", "pending"],
      ["C", "rejected", "bad"],
    ]);
    const [, pending, rejected] = group!.actions;
    expect(pending!.run.allowed).toBe(false);
    expect(pending!.run.reason).toContain("dev-mesh approve");
    expect(rejected!.run.reason).toContain("Rejected on goodspeed");
  });

  it("lists only the newest runs of each action, newest first, with status mapping", async () => {
    const runs = [
      makeRun({ id: "r1", issuedAt: 1, status: "succeeded", startedAt: 1_000, finishedAt: 5_200 }),
      makeRun({ id: "r2", issuedAt: 2, status: "failed", exitCode: 3 }),
      makeRun({ id: "r3", issuedAt: 3, status: "timed_out" }),
      makeRun({ id: "r4", issuedAt: 4, status: "rejected", rejectionReason: "VERSION_MISMATCH" }),
      makeRun({ id: "r5", issuedAt: 5, status: "running" }),
      makeRun({ id: "r6", issuedAt: 6, status: "queued" }),
      makeRun({ id: "other", actionId: "act_other", issuedAt: 99 }),
    ];
    const [group] = buildActionGroups(input({ actions: [await makeAction()], runs }));
    const rows = group!.actions[0]!.runs;
    expect(rows.map((r) => r.id)).toEqual(["r6", "r5", "r4", "r3", "r2"]);
    expect(rows.map((r) => [r.statusLabel, r.tone, r.live])).toEqual([
      ["queued", "neutral", true],
      ["running", "active", true],
      ["rejected", "danger", false],
      ["timed out", "warning", false],
      ["failed", "danger", false],
    ]);
    expect(rows[2]!.detail).toContain("different version");
    expect(rows[4]!.detail).toBe("exit code 3");
  });

  it("formats duration and echoes parameters as printable text", async () => {
    const [group] = buildActionGroups(
      input({
        actions: [await makeAction()],
        runs: [
          makeRun({
            status: "succeeded",
            startedAt: 1_000,
            finishedAt: 5_200,
            params: { suite: "a\u001b[31mb" },
            outputCiphertext: "abc",
          }),
        ],
      }),
    );
    const row = group!.actions[0]!.runs[0]!;
    expect(row.durationLabel).toBe("4.2s");
    expect(row.paramsText).toBe("suite=ab");
    expect(row.hasOutput).toBe(true);
    expect(row.issuerName).toBe("pixel");
  });

  it("shows a run without output fields (what the control plane sends a guest) as having none", async () => {
    // The control plane omits outputCiphertext/outputNonce/outputKeyVersion for guests.
    const [group] = buildActionGroups(
      input({
        actions: [await makeAction()],
        runs: [makeRun({ status: "succeeded", exitCode: 0 })],
      }),
    );
    const row = group!.actions[0]!.runs[0]!;
    expect(row.hasOutput).toBe(false);
    expect(row.statusLabel).toBe("succeeded");
  });

  it("covers every run status", () => {
    expect(Object.keys(RUN_STATUS_VIEW).sort()).toEqual(
      ["failed", "queued", "rejected", "running", "succeeded", "timed_out"].sort(),
    );
  });
});

describe("availability", () => {
  const base = {
    approval: "approved" as const,
    hostName: "goodspeed",
    hostStatus: "online" as const,
  };

  it.each(["guest", "runner"] as const)("%s cannot run, whatever the action state", (role) => {
    expect(runAvailability({ ...base, role })).toEqual({
      allowed: false,
      reason: OWNER_ONLY_REASON,
    });
    expect(runAvailability({ ...base, role, approval: "pending_approval" }).reason).toBe(
      OWNER_ONLY_REASON,
    );
    expect(editAvailability({ role, hostStatus: "online", isSelf: false }).allowed).toBe(false);
  });

  it("lets an owner run an approved action on an active host only", () => {
    expect(runAvailability({ ...base, role: "owner" })).toEqual({ allowed: true, reason: null });
    expect(runAvailability({ ...base, role: "owner", hostStatus: "revoked" }).allowed).toBe(false);
    expect(runAvailability({ ...base, role: "owner", hostStatus: "offline" }).allowed).toBe(true);
  });

  it("lets an owner edit an action on another active host", () => {
    expect(editAvailability({ role: "owner", hostStatus: "online", isSelf: false }).allowed).toBe(
      true,
    );
    expect(editAvailability({ role: "owner", hostStatus: "online", isSelf: true }).allowed).toBe(
      false,
    );
    expect(editAvailability({ role: "owner", hostStatus: "revoked", isSelf: false }).allowed).toBe(
      false,
    );
  });
});

describe("formatDuration", () => {
  it.each([
    [250, "250ms"],
    [4_200, "4.2s"],
    [42_000, "42s"],
    [125_000, "2m 05s"],
  ])("%d ms is %s", (ms, label) => expect(formatDuration(ms)).toBe(label));
});
