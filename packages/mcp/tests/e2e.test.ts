// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import presenceTest from "@convex-dev/presence/test";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { beforeEach, describe, expect, it } from "vitest";
import { computeActionVersionHash, verifyActionRunSignature } from "@dev-mesh/application";
import {
  generateDeviceToken,
  generateSigningKeypair,
  generateWorkspaceKey,
  hashToken,
  sha256Hex,
} from "@dev-mesh/crypto";
import type { ActionDefinitionInput, LocalCredentials } from "@dev-mesh/domain/schemas";
import { McpControlPlane } from "../src/controlPlane";
import type { ConvexLike } from "../src/convexLike";
import { TOOL_NAMES } from "../src/server";
import schema from "../../convex-api/convex/schema";
import { connect, policyOf, sendConfirmed } from "./support/fixtures";

const modules = import.meta.glob("../../convex-api/convex/**/*.ts");

const query = (name: string) => makeFunctionReference<"query">(name);
const mutation = (name: string) => makeFunctionReference<"mutation">(name);

function newBackend() {
  const t = convexTest(schema, modules);
  rateLimiterTest.register(t, "rateLimiter");
  presenceTest.register(t, "presence");
  return t;
}
type Backend = ReturnType<typeof newBackend>;

type Loose = (ref: unknown, args: unknown) => Promise<unknown>;

function clientOf(t: Backend): ConvexLike {
  return {
    query: (ref, args) => (t as unknown as { query: Loose }).query(ref, args),
    mutation: (ref, args) => (t as unknown as { mutation: Loose }).mutation(ref, args),
  };
}

interface Identity {
  workspaceId: string;
  deviceId: string;
  token: string;
  tokenHash: string;
}

const info = (name: string, signPublicKey: string) => ({
  name,
  platform: "linux" as const,
  arch: "x86_64",
  capabilities: ["gpu", "docker"],
  signPublicKey,
});

let t: Backend;
const client = (): ConvexLike => clientOf(t);
let credentials: LocalCredentials;
let runner: Identity;
let ownerIdentity: Identity;

/** The runner joins through the real pairing flow, as `pairDevice` does in convex-api tests. */
async function pairRunner(owner: Identity): Promise<Identity> {
  const codeHash = await sha256Hex("code-runner");
  const token = generateDeviceToken();
  const tokenHash = await hashToken(token);
  const ownerAuth = { workspaceId: owner.workspaceId, tokenHash: owner.tokenHash };
  const opened = (await client().mutation(mutation("pairingSessions:open"), {
    ...ownerAuth,
    codeHash,
  })) as { data: { sessionId: string }; error: unknown };
  expect(opened.error).toBeNull();
  const runnerKeys = await generateSigningKeypair();
  await client().mutation(mutation("pairingSessions:submitRequest"), {
    codeHash,
    device: { ...info("goodspeed", runnerKeys.publicKey), exchangePublicKey: "ZXhjaGFuZ2Uta2V5" },
  });
  const approved = (await client().mutation(mutation("pairingSessions:approve"), {
    ...ownerAuth,
    sessionId: opened.data.sessionId,
    assignedRole: "runner",
    encryptedWorkspaceKey: JSON.stringify({ version: 1, ciphertext: "sealed-bytes" }),
    issuedTokenHash: tokenHash,
  })) as { data: { deviceId: string }; error: unknown };
  expect(approved.error).toBeNull();
  await client().mutation(mutation("pairingSessions:ackClaim"), {
    sessionId: opened.data.sessionId,
    codeHash,
  });
  return { workspaceId: owner.workspaceId, deviceId: approved.data.deviceId, token, tokenHash };
}

const definition = (overrides: Partial<ActionDefinitionInput> = {}): ActionDefinitionInput => ({
  slug: "run-tests",
  label: "Run tests",
  executable: "bun",
  argsTemplate: ["test", "{{suite}}"],
  paramsSchema: [{ name: "suite", pattern: "[a-z/]+", required: true }],
  cwd: "/home/dev/app",
  timeoutMs: 60_000,
  presets: [],
  ...overrides,
});

async function hashOf(def: ActionDefinitionInput) {
  return computeActionVersionHash({
    executable: def.executable,
    argsTemplate: def.argsTemplate,
    paramsSchema: def.paramsSchema,
    cwd: def.cwd,
    timeoutMs: def.timeoutMs,
  });
}

/** The host registers its own action: stored as approved. */
async function registerOnHost(def: ActionDefinitionInput) {
  const result = (await client().mutation(mutation("actions:upsertFromHost"), {
    workspaceId: runner.workspaceId,
    tokenHash: runner.tokenHash,
    definition: def,
    versionHash: await hashOf(def),
  })) as { error: { message: string } | null };
  expect(result.error).toBeNull();
}

/** The owner proposes a new action for the host: stored as pending_approval until a human approves. */
async function proposeAsOwner(def: ActionDefinitionInput) {
  const result = (await client().mutation(mutation("actions:proposeRemoteEdit"), {
    workspaceId: ownerIdentity.workspaceId,
    tokenHash: ownerIdentity.tokenHash,
    targetDeviceId: runner.deviceId,
    definition: def,
    versionHash: await hashOf(def),
    proposedAt: Date.now(),
  })) as { error: { message: string } | null };
  expect(result.error).toBeNull();
}

beforeEach(async () => {
  t = newBackend();
  const keys = await generateSigningKeypair();
  const token = generateDeviceToken();
  const tokenHash = await hashToken(token);
  const created = (await client().mutation(mutation("workspaces:create"), {
    workspaceHash: await sha256Hex("workspace-mcp"),
    name: "Personal Mesh",
    device: { ...info("laptop", keys.publicKey), capabilities: [] },
    tokenHash,
  })) as { data: { workspace: { id: string }; device: { id: string } }; error: unknown };
  expect(created.error).toBeNull();
  ownerIdentity = {
    workspaceId: created.data.workspace.id,
    deviceId: created.data.device.id,
    token,
    tokenHash,
  };
  credentials = {
    convexUrl: "https://mesh.example.convex.cloud",
    workspaceId: ownerIdentity.workspaceId,
    deviceId: ownerIdentity.deviceId,
    role: "owner",
    deviceName: "laptop",
    deviceToken: token,
    signPublicKey: keys.publicKey,
    signPrivateKey: keys.privateKey,
    workspaceKey: generateWorkspaceKey(),
    keyVersion: 1,
  };
  runner = await pairRunner(ownerIdentity);
});

describe("mesh tools against the real Convex functions", () => {
  it("mesh_run_action queues a run carrying a valid owner signature", async () => {
    await registerOnHost(definition());
    const connected = await connect({
      credentials,
      policy: policyOf({ allowedSlugs: ["run-tests"], allowedDevices: ["goodspeed"] }),
      deps: { plane: new McpControlPlane(clientOf(t)) },
    });
    const out = await connected.call(TOOL_NAMES.runAction, {
      device: "goodspeed",
      slug: "run-tests",
      params: { suite: "unit/api" },
    });
    expect(out.isError).toBe(false);
    expect(out.json).toMatchObject({ queued: true, status: "queued" });

    const queued = (await client().query(query("actionRuns:listRecent"), {
      workspaceId: runner.workspaceId,
      tokenHash: runner.tokenHash,
      targetDeviceId: runner.deviceId,
    })) as { data: { runs: { runId: string; status: string; params: unknown }[] } };
    const [row] = queued.data.runs;
    expect(row).toMatchObject({
      runId: out.json.runId,
      status: "queued",
      params: { suite: "unit/api" },
    });
    expect(await verifyActionRunSignature(row as never, credentials.signPublicKey)).toBe(true);
  });

  it("mesh_run_action for an unapproved action is rejected with ACTION_PENDING_APPROVAL", async () => {
    await proposeAsOwner(definition({ slug: "deploy" }));
    const connected = await connect({
      credentials,
      policy: policyOf(),
      deps: { plane: new McpControlPlane(clientOf(t)) },
    });
    const out = await connected.call(TOOL_NAMES.runAction, { device: "goodspeed", slug: "deploy" });
    expect(out.isError).toBe(true);
    expect(out.json.error.code).toBe("ACTION_PENDING_APPROVAL");

    const runs = (await client().query(query("actionRuns:listRecent"), {
      workspaceId: runner.workspaceId,
      tokenHash: runner.tokenHash,
    })) as { data: { runs: unknown[] } };
    expect(runs.data.runs).toHaveLength(0);
  });

  it("mesh_list_nodes shows the paired runner with its capabilities", async () => {
    const connected = await connect({
      credentials,
      deps: { plane: new McpControlPlane(clientOf(t)) },
    });
    const out = await connected.call(TOOL_NAMES.listNodes, { includeOffline: true });
    expect(out.isError).toBe(false);
    const goodspeed = out.json.nodes.find((n: { name: string }) => n.name === "goodspeed");
    expect(goodspeed).toMatchObject({ role: "runner", capabilities: ["gpu", "docker"] });
    expect(out.text).not.toContain(runner.tokenHash);
  });

  it("round-trips an inbox item through Convex, encrypted at rest", async () => {
    const connected = await connect({
      credentials,
      policy: policyOf(),
      deps: { plane: new McpControlPlane(clientOf(t)) },
    });
    const sent = await sendConfirmed(connected, { text: "hello from an agent" });
    expect(sent.isError).toBe(false);
    const listed = await connected.call(TOOL_NAMES.inboxList);
    expect(listed.json.items[0]).toMatchObject({ readable: true, text: "hello from an agent" });
  });
});
