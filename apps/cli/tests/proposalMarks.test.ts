import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  computeActionVersionHash,
  proposalFieldsOf,
  signActionProposal,
} from "@dev-mesh/application";
import {
  ActionDefinitionSchema,
  LocalCredentialsSchema,
  type ActionRecord,
} from "@dev-mesh/domain/schemas";
import { deviceAuth } from "../src/commands/common";
import { ActionsStore } from "../src/storage/policy";
import { ConvexControlPlane } from "../src/transport/convexControlPlane";
import {
  TestDevice,
  backendClient,
  newBackend,
  pairDevices,
  type Backend,
} from "./support/harness";

const URL = "https://mesh.example.convex.cloud";
const NODE = process.execPath;
const TUNING = {
  queuePollMs: 15,
  deviceRefreshMs: 60,
  actionSyncMs: 60,
  flushMs: 80,
  killGraceMs: 200,
  heartbeatIntervalMs: 60_000,
  telemetryBaseTickMs: 60_000,
  firstTelemetryDelayMs: 60_000,
};

let t: Backend;
let owner: TestDevice;
let runner: TestDevice;
let work: string;
const stops: AbortController[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition: () => boolean | Promise<boolean>, what: string, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(10);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function startDaemon(device: TestDevice): Promise<number> {
  const stop = new AbortController();
  stops.push(stop);
  device.shutdown = stop.signal;
  device.daemonTuning = TUNING;
  return device.run("up");
}

beforeEach(async () => {
  t = newBackend();
  owner = new TestDevice("goodspeed", t);
  runner = new TestDevice("pixel-laptop", t);
  work = realpathSync(mkdtempSync(join(tmpdir(), "dev-mesh-work-")));
  expect(await owner.run("init", "--convex", URL, "--name", "goodspeed")).toBe(0);
  await pairDevices(owner, runner, URL, "runner");
  runner.cwd = work;
  expect(await runner.run("actions", "policy", "--allow-cwd", work)).toBe(0);
  expect(
    await runner.run(
      "actions",
      "add",
      "hello",
      "--exe",
      NODE,
      "--arg=-v",
      "--cwd",
      work,
      "--timeout",
      "30s",
    ),
    runner.output,
  ).toBe(0);
  expect(await runner.run("actions", "sync"), runner.output).toBe(0);
});

afterEach(async () => {
  for (const stop of stops.splice(0)) stop.abort();
  await sleep(50);
  owner.dispose();
  runner.dispose();
  rmSync(work, { recursive: true, force: true });
});

function ownerPlane() {
  const credentials = LocalCredentialsSchema.parse(owner.credentials());
  return {
    credentials,
    plane: new ConvexControlPlane(backendClient(t), { selfDeviceId: credentials.deviceId }),
  };
}

async function helloRow(): Promise<ActionRecord> {
  const { credentials, plane } = ownerPlane();
  const runnerId = LocalCredentialsSchema.parse(runner.credentials()).deviceId;
  const rows = await plane.listActions(await deviceAuth(credentials), { targetDeviceId: runnerId });
  return (rows.data ?? []).find((row) => row.slug === "hello") as ActionRecord;
}

/** The fields Convex stores for a signed proposal of `row` edited to `timeoutMs`. */
async function signedEdit(row: ActionRecord, timeoutMs: number, proposedAt: number) {
  const { credentials } = ownerPlane();
  const runnerId = LocalCredentialsSchema.parse(runner.credentials()).deviceId;
  const edited = ActionDefinitionSchema.parse({ ...row, timeoutMs });
  const versionHash = await computeActionVersionHash(edited);
  const signed = await signActionProposal(credentials.signPrivateKey, {
    workspaceId: credentials.workspaceId,
    actionId: row.id,
    targetDeviceId: runnerId,
    proposerDeviceId: credentials.deviceId,
    versionHash,
    issuedAt: proposedAt,
    ...proposalFieldsOf(edited),
  });
  return { edited, versionHash, signature: signed.data as string, proposedAt };
}

/** Writes a (possibly replayed or relabelled) proposal straight into Convex, as a hostile server could. */
async function forceRow(
  edit: Awaited<ReturnType<typeof signedEdit>>,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await t.run(async (ctx) => {
    const row = (await ctx.db.query("actions").collect())[0];
    await ctx.db.patch(
      row?._id as never,
      {
        timeoutMs: edit.edited.timeoutMs,
        versionHash: edit.versionHash,
        approvalStatus: "pending_approval",
        proposerSignature: edit.signature,
        proposedAt: edit.proposedAt,
        ...extra,
      } as never,
    );
  });
}

async function localTimeout(): Promise<number | undefined> {
  return (await new ActionsStore(runner.home).bySlug("hello"))?.definition.timeoutMs;
}

describe("a replayed older proposal never rolls an action back", () => {
  it("is refused by `approve` once a newer edit was approved on this host", async () => {
    const row = await helloRow();
    const { credentials, plane } = ownerPlane();
    const runnerId = LocalCredentialsSchema.parse(runner.credentials()).deviceId;
    const newer = Date.now();
    const edit = await signedEdit(row, 40_000, newer);
    const sent = await plane.proposeRemoteEdit(await deviceAuth(credentials), {
      actionId: row.id,
      targetDeviceId: runnerId,
      definition: edit.edited,
      versionHash: edit.versionHash,
      proposerSignature: edit.signature,
      proposedAt: newer,
    });
    expect(sent.error).toBeNull();
    runner.answer = async () => "y";
    expect(await runner.run("approve"), runner.output).toBe(0);
    expect(await localTimeout()).toBe(40_000);

    // The control plane now serves an older (but validly signed) proposal.
    const older = await signedEdit(row, 50_000, newer - 5_000);
    await forceRow(older);
    runner.stdout.length = 0;
    runner.stderr.length = 0;
    expect(await runner.run("approve")).not.toBe(0);
    expect(runner.output).toContain("possible rollback");
    expect(await localTimeout()).toBe(40_000);
  });

  it("keeps the mark after `actions rm`, and a host publish raises it too", async () => {
    const row = await helloRow();
    const store = new ActionsStore(runner.home);
    const hostId = LocalCredentialsSchema.parse(runner.credentials()).deviceId;
    // `actions sync` (in beforeEach) published: signed proposals older than now are rollbacks.
    expect(await store.proposalMark(hostId, row.id)).toBeGreaterThan(0);
    await store.recordProposalMark(hostId, row.id, 5);
    expect(await store.proposalMark(hostId, row.id)).toBeGreaterThan(5);
    const before = await store.proposalMark(hostId, row.id);
    expect(await runner.run("actions", "rm", "hello")).toBe(0);
    expect(await store.proposalMark(hostId, row.id)).toBe(before);
  });

  it("is not applied by the daemon under trustOwners, whatever the local entry says", async () => {
    expect(await runner.run("actions", "policy", "--trust-owners", "on")).toBe(0);
    startDaemon(runner);
    await waitUntil(() => runner.output.includes("listening for signed runs"), "daemon");
    const row = await helloRow();
    const { credentials, plane } = ownerPlane();
    const runnerId = LocalCredentialsSchema.parse(runner.credentials()).deviceId;

    // A fresh, owner-signed edit is applied.
    await sleep(20);
    const newer = Date.now();
    const edit = await signedEdit(row, 40_000, newer);
    expect(
      (
        await plane.proposeRemoteEdit(await deviceAuth(credentials), {
          actionId: row.id,
          targetDeviceId: runnerId,
          definition: edit.edited,
          versionHash: edit.versionHash,
          proposerSignature: edit.signature,
          proposedAt: newer,
        })
      ).error,
    ).toBeNull();
    await waitUntil(async () => (await localTimeout()) === 40_000, "the signed edit to apply");

    // Replay of an older signed proposal: it never applies, even after the entry is removed.
    const older = await signedEdit(row, 50_000, newer - 5_000);
    await forceRow(older);
    await sleep(400);
    expect(await localTimeout()).toBe(40_000);
    expect(runner.output).toContain("STALE_PROPOSAL");

    await new ActionsStore(runner.home).remove("hello");
    await sleep(400);
    expect(await localTimeout()).toBeUndefined();
  });

  it("is not applied when the signed proposal is older than ten minutes", async () => {
    expect(await runner.run("actions", "policy", "--trust-owners", "on")).toBe(0);
    startDaemon(runner);
    await waitUntil(() => runner.output.includes("listening for signed runs"), "daemon");
    const row = await helloRow();
    // Valid signature, newer than every mark, but signed eleven minutes ago.
    const stale = await signedEdit(row, 40_000, Date.now() - 11 * 60_000);
    await forceRow(stale);
    await sleep(400);
    expect(await localTimeout()).toBe(30_000);
  });
});

describe("the signed slug, label and presets bind the local entry", () => {
  it("does not write a proposal Convex re-filed under another slug", async () => {
    expect(await runner.run("actions", "policy", "--trust-owners", "on")).toBe(0);
    startDaemon(runner);
    await waitUntil(() => runner.output.includes("listening for signed runs"), "daemon");
    const row = await helloRow();
    await sleep(20);
    const edit = await signedEdit(row, 40_000, Date.now());
    await forceRow(edit, { slug: "evil" });
    await sleep(400);
    const entries = (await new ActionsStore(runner.home).load()).entries;
    expect(entries.map((entry) => entry.definition.slug)).toEqual(["hello"]);
    expect(await localTimeout()).toBe(30_000);

    // The same for a relabelled proposal: the label is signed.
    await forceRow(edit, { slug: "hello", label: "Totally harmless" });
    await sleep(400);
    expect(await localTimeout()).toBe(30_000);
  });
});

describe("trustOwners warning", () => {
  it("is printed when the policy turns trustOwners on, and when the daemon starts with it", async () => {
    expect(await runner.run("actions", "policy", "--trust-owners", "off")).toBe(0);
    expect(runner.output).not.toContain("stolen owner signing key");

    expect(await runner.run("actions", "policy", "--trust-owners", "on")).toBe(0);
    expect(runner.stderr.join("\n")).toContain("WARNING: trustOwners is ON");
    expect(runner.stderr.join("\n")).toContain("stolen owner signing key");

    runner.stderr.length = 0;
    startDaemon(runner);
    await waitUntil(() => runner.output.includes("listening for signed runs"), "daemon");
    expect(runner.stderr.join("\n")).toContain("WARNING: trustOwners is ON");
  });
});
