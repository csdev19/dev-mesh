import { actionRunSigningBody, computeActionVersionHash } from "@dev-mesh/application";
import { generateSigningKeypair, signCanonical, type KeypairStrings } from "@dev-mesh/crypto";
import type { ActionDefinitionInput, ActionRunRequest } from "@dev-mesh/domain/schemas";
import { api } from "../../convex/_generated/api";
import type { Backend } from "./backend";
import { auth, deviceInfo, hex, type Ctx } from "./fixtures";

/** An owner whose registered `signPublicKey` is real, so signed runs verify. */
export interface SigningOwner extends Ctx {
  keys: KeypairStrings;
}

export async function createSigningWorkspace(t: Backend, label = "a"): Promise<SigningOwner> {
  const keys = await generateSigningKeypair();
  const tokenHash = hex(`owner-token-${label}`);
  const result = await t.mutation(api.workspaces.create, {
    workspaceHash: hex(`workspace-${label}`),
    name: "Personal Mesh",
    device: { ...deviceInfo("owner-box"), signPublicKey: keys.publicKey },
    tokenHash,
  });
  if (result.error !== null) throw new Error(result.error.message);
  return {
    workspaceId: result.data.workspace.id,
    tokenHash,
    deviceId: result.data.device.id,
    keys,
  };
}

export const testDefinition = (overrides: Partial<ActionDefinitionInput> = {}) =>
  ({
    slug: "run-tests",
    label: "Run tests",
    executable: "bun",
    argsTemplate: ["test", "{{suite}}"],
    paramsSchema: [{ name: "suite", pattern: "[a-z/]+", required: true }],
    cwd: "/home/dev/app",
    timeoutMs: 60_000,
    presets: [],
    ...overrides,
  }) satisfies ActionDefinitionInput;

export async function hashOf(definition: ActionDefinitionInput): Promise<string> {
  return computeActionVersionHash({
    executable: definition.executable,
    argsTemplate: definition.argsTemplate,
    paramsSchema: definition.paramsSchema,
    cwd: definition.cwd,
    timeoutMs: definition.timeoutMs,
  });
}

/** `actions.upsertFromHost` as `host`, returning the stored row. */
export async function registerAction(
  t: Backend,
  host: Ctx,
  overrides: Partial<ActionDefinitionInput> = {},
) {
  const definition = testDefinition(overrides);
  const result = await t.mutation(api.actions.upsertFromHost, {
    ...auth(host),
    definition,
    versionHash: await hashOf(definition),
  });
  if (result.error !== null) throw new Error(result.error.message);
  return result.data;
}

let counter = 0;
export function nextIds() {
  counter += 1;
  const n = String(counter).padStart(16, "0");
  return { runId: `run-${n}`, nonce: `nonce-${n}${"x".repeat(6)}` };
}

export interface RunBuild {
  owner: SigningOwner;
  actionId: string;
  actionVersionHash: string;
  targetDeviceId: string;
  overrides?: Partial<Omit<ActionRunRequest, "signature">>;
  /** Sign with this private key instead of the owner's. */
  signWith?: string;
}

/**
 * A signed run request, deliberately built without `signActionRunRequest`'s
 * validation so tests can sign stale, expired or over-long windows.
 */
export async function buildRun(input: RunBuild): Promise<ActionRunRequest> {
  const now = Date.now();
  const payload = {
    ...nextIds(),
    workspaceId: input.owner.workspaceId,
    actionId: input.actionId,
    actionVersionHash: input.actionVersionHash,
    targetDeviceId: input.targetDeviceId,
    issuerDeviceId: input.owner.deviceId,
    params: { suite: "unit" },
    cwd: "/home/dev/app",
    issuedAt: now,
    expiresAt: now + 60_000,
    ...input.overrides,
  };
  const signature = await signCanonical(
    input.signWith ?? input.owner.keys.privateKey,
    actionRunSigningBody(payload),
  );
  return { ...payload, signature };
}

export function triggerArgs(who: Pick<Ctx, "tokenHash">, run: ActionRunRequest) {
  return { tokenHash: who.tokenHash, ...run };
}
