import {
  createNonceCache,
  sealActionRunOutput,
  verifyActionProposal,
  verifyActionRunOnRunner,
  verifyActionRunSignature,
} from "@dev-mesh/application";
import {
  generateDeviceToken,
  generateExchangeKeypair,
  generateSigningKeypair,
  generateWorkspaceKey,
} from "@dev-mesh/crypto";
import { DEFAULT_HOST_POLICY, type ActionRecord } from "@dev-mesh/domain/schemas";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeAction, makeRun } from "../../test/actionFixtures";
import type { WebControlPlane } from "../control-plane/controlPlane";
import type { WebCredentials } from "../web-keystore/credentials";
import { createMemoryStorage, createWebKeyStore } from "../web-keystore/keyStore";
import { buildEditedDefinition, draftFromAction } from "../views/actionEdit";
import { createDeviceActions } from "./deviceActions";

const NOW = 1_800_000_000_000;

let owner: WebCredentials;
let guest: WebCredentials;
let runner: WebCredentials;

beforeEach(async () => {
  const sign = await generateSigningKeypair();
  const exchange = await generateExchangeKeypair();
  const base = {
    workspaceId: "ws_1",
    deviceId: "dev_me",
    deviceToken: generateDeviceToken(),
    workspaceKey: generateWorkspaceKey(),
    keyVersion: 1,
    convexUrl: "https://example-123.convex.cloud",
  };
  owner = {
    ...base,
    role: "owner",
    deviceName: "Pixel",
    signPublicKey: sign.publicKey,
    signPrivateKey: sign.privateKey,
    exchangePrivateKey: exchange.privateKey,
  };
  runner = { ...owner, role: "runner" };
  guest = { ...base, role: "guest", deviceName: "Web (PWA)" };
});

function fakePlane(action?: ActionRecord) {
  const plane = {
    triggerRun: vi.fn(async (_auth: unknown, run: { runId: string }) => ({
      data: { id: "row_1", runId: run.runId, status: "queued" as const },
      error: null,
    })),
    proposeRemoteEdit: vi.fn(async (_auth: unknown, input: { actionId?: string }) => ({
      data: { ...(action as ActionRecord), approvalStatus: "pending_approval" as const },
      error: null,
      input,
    })),
  };
  return plane;
}

function actionsFor(credentials: WebCredentials, plane: ReturnType<typeof fakePlane>) {
  return createDeviceActions({
    credentials,
    plane: plane as unknown as WebControlPlane,
    keyStore: createWebKeyStore(createMemoryStorage()),
    now: () => NOW,
  });
}

describe("runAction", () => {
  it("signs the run with the stored key and calls the control plane exactly once", async () => {
    const action = await makeAction();
    const plane = fakePlane();
    const result = await actionsFor(owner, plane).runAction({
      action,
      params: { suite: "packages/domain" },
    });

    expect(result.error).toBeNull();
    expect(plane.triggerRun).toHaveBeenCalledTimes(1);
    const [auth, run] = plane.triggerRun.mock.calls[0] as unknown as [
      { workspaceId: string; tokenHash: string },
      Parameters<typeof verifyActionRunSignature>[0],
    ];
    expect(auth.workspaceId).toBe("ws_1");
    expect(auth.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(run).toMatchObject({
      actionId: action.id,
      actionVersionHash: action.versionHash,
      targetDeviceId: action.targetDeviceId,
      issuerDeviceId: "dev_me",
      issuedAt: NOW,
      cwd: action.cwd,
      // The effective value of every declared parameter, the default included.
      params: { suite: "packages/domain", verbose: "no" },
    });
    expect(await verifyActionRunSignature(run, owner.signPublicKey as string)).toBe(true);
    // Nothing the control plane receives holds a key.
    expect(JSON.stringify(plane.triggerRun.mock.calls)).not.toContain(owner.signPrivateKey);
    expect(JSON.stringify(plane.triggerRun.mock.calls)).not.toContain(owner.workspaceKey);
  });

  it("produces a run the real runner gate accepts", async () => {
    const action = await makeAction();
    const plane = fakePlane();
    await actionsFor(owner, plane).runAction({ action, params: { suite: "packages/domain" } });
    const [, run] = plane.triggerRun.mock.calls[0] as unknown as [unknown, unknown];

    const verdict = await verifyActionRunOnRunner({
      run,
      localApprovedAction: {
        actionId: action.id,
        approvalStatus: "approved",
        definition: {
          executable: action.executable,
          argsTemplate: action.argsTemplate,
          paramsSchema: action.paramsSchema,
          cwd: action.cwd,
          timeoutMs: action.timeoutMs,
        },
      },
      ownerPublicKeys: [
        { deviceId: "dev_me", signPublicKey: owner.signPublicKey as string, role: "owner" },
      ],
      seenNonces: createNonceCache(),
      nowMs: NOW + 1_000,
      workspaceId: "ws_1",
      runnerDeviceId: action.targetDeviceId,
      policy: { ...DEFAULT_HOST_POLICY, allowedCwdPrefixes: ["/home/dev/work"] },
      activeRuns: 0,
    });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) expect(verdict.command.argv).toEqual(["test", "packages/domain"]);
  });

  it.each([
    ["injection", "; touch /tmp/pwned"],
    ["newline", "a\nb"],
    ["leading dash", "--help"],
  ])("never signs or sends a %s value", async (_name, suite) => {
    const plane = fakePlane();
    const result = await actionsFor(owner, plane).runAction({
      action: await makeAction(),
      params: { suite },
    });
    expect(result.error).not.toBeNull();
    expect(plane.triggerRun).not.toHaveBeenCalled();
  });

  it("refuses a parameter the action does not declare (no free-text bypass)", async () => {
    const plane = fakePlane();
    const result = await actionsFor(owner, plane).runAction({
      action: await makeAction(),
      params: { suite: "ok", extra: "--flag" },
    });
    expect(result.error?.message).toContain("Unknown parameter");
    expect(plane.triggerRun).not.toHaveBeenCalled();
  });

  it.each([
    ["guest", () => guest],
    ["runner", () => runner],
  ])(
    "a %s is refused by the handler itself, before anything is signed or sent",
    async (_n, who) => {
      const plane = fakePlane();
      const actions = actionsFor(who(), plane);
      const result = await actions.runAction({
        action: await makeAction(),
        params: { suite: "packages/domain" },
      });
      expect(result.error?.code).toBe("UNAUTHORIZED");
      expect(plane.triggerRun).not.toHaveBeenCalled();
      expect(actions.can("triggerRun")).toBe(false);
    },
  );

  it.each(["pending_approval", "rejected"] as const)(
    "refuses to run an action that is %s on its host",
    async (approvalStatus) => {
      const plane = fakePlane();
      const result = await actionsFor(owner, plane).runAction({
        action: await makeAction({ approvalStatus }),
        params: { suite: "packages/domain" },
      });
      expect(result.error?.message).toContain("not approved");
      expect(plane.triggerRun).not.toHaveBeenCalled();
    },
  );

  it("refuses a catalog row whose version hash does not match its fields", async () => {
    const plane = fakePlane();
    const tampered = await makeAction({ versionHash: "b".repeat(64) });
    const result = await actionsFor(owner, plane).runAction({
      action: tampered,
      params: { suite: "packages/domain" },
    });
    expect(result.error?.message).toContain("version hash");
    expect(plane.triggerRun).not.toHaveBeenCalled();
  });
});

describe("proposeActionEdit", () => {
  it("signs the new version hash for the target host and proposes it", async () => {
    const action = await makeAction();
    const plane = fakePlane(action);
    const built = buildEditedDefinition(action, { ...draftFromAction(action), executable: "npm" });
    if (!built.ok) throw new Error("fixture edit must be valid");

    const result = await actionsFor(owner, plane).proposeActionEdit({
      action,
      definition: built.definition,
    });
    expect(result.error).toBeNull();
    expect(result.data?.approvalStatus).toBe("pending_approval");
    expect(plane.proposeRemoteEdit).toHaveBeenCalledTimes(1);
    const [, sent] = plane.proposeRemoteEdit.mock.calls[0] as unknown as [
      unknown,
      {
        actionId: string;
        targetDeviceId: string;
        versionHash: string;
        proposerSignature: string;
        proposedAt: number;
        definition: { executable: string };
      },
    ];
    expect(sent).toMatchObject({
      actionId: action.id,
      targetDeviceId: "dev_host",
      proposedAt: NOW,
    });
    expect(sent.definition.executable).toBe("npm");
    expect(sent.versionHash).not.toBe(action.versionHash);

    // A host with --trust-owners accepts exactly this signature, and no other edit.
    const verdict = await verifyActionProposal({
      proposal: {
        workspaceId: "ws_1",
        actionId: action.id,
        targetDeviceId: "dev_host",
        proposerDeviceId: "dev_me",
        definition: built.definition,
        versionHash: sent.versionHash,
        proposerSignature: sent.proposerSignature,
        proposedAt: sent.proposedAt,
      },
      localApprovedAction: {
        actionId: action.id,
        approvalStatus: "approved",
        definition: {
          executable: action.executable,
          argsTemplate: action.argsTemplate,
          paramsSchema: action.paramsSchema,
          cwd: action.cwd,
          timeoutMs: action.timeoutMs,
        },
      },
      ownerPublicKeys: [
        { deviceId: "dev_me", signPublicKey: owner.signPublicKey as string, role: "owner" },
      ],
      policy: { ...DEFAULT_HOST_POLICY, trustOwners: true, allowedCwdPrefixes: ["/home/dev/work"] },
      workspaceId: "ws_1",
      runnerDeviceId: "dev_host",
      nowMs: NOW + 1_000,
    });
    expect(verdict.decision).toBe("approve");

    // The signature also binds the slug: Convex cannot file this edit under another one.
    const rebound = await verifyActionProposal({
      proposal: {
        workspaceId: "ws_1",
        actionId: action.id,
        targetDeviceId: "dev_host",
        proposerDeviceId: "dev_me",
        definition: { ...built.definition, slug: "other-slug" },
        versionHash: sent.versionHash,
        proposerSignature: sent.proposerSignature,
        proposedAt: sent.proposedAt,
      },
      localApprovedAction: null,
      ownerPublicKeys: [
        { deviceId: "dev_me", signPublicKey: owner.signPublicKey as string, role: "owner" },
      ],
      policy: { ...DEFAULT_HOST_POLICY, trustOwners: true, allowedCwdPrefixes: ["/home/dev/work"] },
      workspaceId: "ws_1",
      runnerDeviceId: "dev_host",
      nowMs: NOW + 1_000,
    });
    expect(rebound).toMatchObject({ decision: "pending_approval", reason: "BAD_SIGNATURE" });
  });

  it("refuses guests and runners without calling the control plane", async () => {
    const action = await makeAction();
    const built = buildEditedDefinition(action, { ...draftFromAction(action), executable: "npm" });
    if (!built.ok) throw new Error("fixture edit must be valid");
    for (const who of [guest, runner]) {
      const plane = fakePlane(action);
      const result = await actionsFor(who, plane).proposeActionEdit({
        action,
        definition: built.definition,
      });
      expect(result.error?.code).toBe("UNAUTHORIZED");
      expect(plane.proposeRemoteEdit).not.toHaveBeenCalled();
    }
  });

  it("refuses to edit an action that targets this very device, and a changed slug", async () => {
    const plane = fakePlane();
    const own = await makeAction({ targetDeviceId: "dev_me" });
    const built = buildEditedDefinition(own, draftFromAction(own));
    if (!built.ok) throw new Error("fixture edit must be valid");
    expect(
      (
        await actionsFor(owner, plane).proposeActionEdit({
          action: own,
          definition: built.definition,
        })
      ).error,
    ).not.toBeNull();

    const action = await makeAction();
    const other = buildEditedDefinition(action, draftFromAction(action));
    if (!other.ok) throw new Error("fixture edit must be valid");
    const renamed = await actionsFor(owner, plane).proposeActionEdit({
      action,
      definition: { ...other.definition, slug: "renamed" },
    });
    expect(renamed.error?.message).toContain("slug");
    expect(plane.proposeRemoteEdit).not.toHaveBeenCalled();
  });
});

describe("openRunOutput", () => {
  async function sealed(text: string, keyVersion = 1, key = owner.workspaceKey) {
    const result = await sealActionRunOutput({
      workspaceKey: key,
      workspaceId: "ws_1",
      runId: "run_aaaaaaaaaaaaaaaa",
      keyVersion,
      text,
    });
    if (result.error) throw new Error("seal failed");
    return makeRun({ status: "succeeded", ...result.data });
  }

  it("decrypts the tail under the stored key and strips escape sequences", async () => {
    const run = await sealed(
      "\u001b[31mFAIL\u001b[0m packages/domain\n\u001b]0;pwned\u0007done\u0008\u0000",
    );
    const result = await actionsFor(owner, fakePlane()).openRunOutput(run);
    expect(result).toEqual({ kind: "text", text: "FAIL packages/domain\ndone" });
  });

  it("returns markup as inert text for the renderer to escape", async () => {
    const run = await sealed('<img src=x onerror="alert(1)">');
    const result = await actionsFor(owner, fakePlane()).openRunOutput(run);
    expect(result).toEqual({ kind: "text", text: '<img src=x onerror="alert(1)">' });
  });

  it("reports a run sealed under another key version without trying to decrypt", async () => {
    const run = await sealed("secret", 2);
    const result = await actionsFor(owner, fakePlane()).openRunOutput(run);
    expect(result).toEqual({ kind: "different_key" });
  });

  it("reports tampering as a failure, with no key material in the message", async () => {
    const run = await sealed("hello", 1, generateWorkspaceKey());
    const result = await actionsFor(owner, fakePlane()).openRunOutput(run);
    expect(result.kind).toBe("failed");
    expect(JSON.stringify(result)).not.toContain(owner.workspaceKey);
  });

  it("returns none for a run without output", async () => {
    expect(await actionsFor(owner, fakePlane()).openRunOutput(makeRun())).toEqual({ kind: "none" });
  });

  it("is owner only", async () => {
    const run = await sealed("hello");
    for (const who of [guest, runner]) {
      const result = await actionsFor(who, fakePlane()).openRunOutput(run);
      expect(result.kind).toBe("failed");
    }
  });
});
