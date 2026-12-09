import { computeActionVersionHash } from "@dev-mesh/application";
import {
  ActionRecordSchema,
  type ActionRecord,
  type ActionRun,
  type Device,
} from "@dev-mesh/domain/schemas";

/** A valid catalog row; the version hash is the real one, so signing and hash checks pass. */
export async function makeAction(overrides: Partial<ActionRecord> = {}): Promise<ActionRecord> {
  const base = {
    id: "act_1",
    workspaceId: "ws_1",
    targetDeviceId: "dev_host",
    slug: "unit-tests",
    label: "Unit tests",
    description: "Runs the suite",
    projectTag: "dev-mesh",
    executable: "bun",
    argsTemplate: ["test", "{{suite}}"],
    paramsSchema: [
      { name: "suite", pattern: "[A-Za-z0-9_./-]+", required: true },
      { name: "verbose", pattern: "yes|no", required: false, defaultValue: "no" },
    ],
    cwd: "/home/dev/work/dev-mesh",
    timeoutMs: 120_000,
    presets: [{ name: "domain", params: { suite: "packages/domain" } }],
    approvalStatus: "approved" as const,
    proposedByDeviceId: "dev_host",
    updatedAt: 1_000,
    ...overrides,
  };
  const versionHash =
    overrides.versionHash ??
    (await computeActionVersionHash({
      executable: base.executable,
      argsTemplate: base.argsTemplate,
      paramsSchema: base.paramsSchema,
      cwd: base.cwd,
      timeoutMs: base.timeoutMs,
    }));
  return ActionRecordSchema.parse({ ...base, versionHash });
}

export function makeDevice(id: string, overrides: Partial<Device> = {}): Device {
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

export function makeRun(overrides: Partial<ActionRun> = {}): ActionRun {
  return {
    id: "row_1",
    runId: "run_aaaaaaaaaaaaaaaa",
    workspaceId: "ws_1",
    actionId: "act_1",
    actionVersionHash: "a".repeat(64),
    targetDeviceId: "dev_host",
    issuerDeviceId: "dev_me",
    params: { suite: "packages/domain" },
    cwd: "/home/dev/work/dev-mesh",
    issuedAt: 10_000,
    nonce: "n".repeat(22),
    expiresAt: 70_000,
    signature: "sig",
    status: "queued",
    ...overrides,
  };
}
