import { describe, expect, it } from "vitest";
import {
  deriveExchangePublicKey,
  generatePairingCode,
  generateSigningKeypair,
  generateWorkspaceKey,
  hashToken,
  sealPayload,
} from "@dev-mesh/crypto";
import type { LocalCredentials } from "@dev-mesh/domain/schemas";
import {
  approveJoin,
  buildInviteUri,
  claimApproval,
  getPendingJoin,
  initWorkspace,
  openPairing,
  openSealedWorkspaceKey,
  parseInvite,
  rejectJoin,
  revokeDevice,
  rotateWorkspaceKey,
  submitJoin,
  workspaceKeyRotationContext,
  type DeviceProfile,
} from "../useCases";
import { parseEnvelope, serializeEnvelope, signEnvelope } from "../useCases/signedEnvelope";
import { FakeControlPlane, FakeCredentialStore, FakeTrustStore } from "./mocks/fakeControlPlane";

const CONVEX_URL = "https://example-123.convex.cloud";
const profile = (name: string): DeviceProfile => ({ name, platform: "linux", capabilities: [] });

/** One simulated machine: credentials file plus trust cache. */
interface Machine {
  readonly store: FakeCredentialStore;
  readonly trust: FakeTrustStore;
  readonly creds: LocalCredentials;
}

async function makeOwner(plane: FakeControlPlane): Promise<Machine> {
  const store = new FakeCredentialStore();
  const init = await initWorkspace(
    { workspaces: plane, credentials: store },
    { convexUrl: CONVEX_URL, workspaceName: "home", device: profile("laptop") },
  );
  expect(init.error).toBeNull();
  return { store, trust: new FakeTrustStore(), creds: store.current as LocalCredentials };
}

/** Opens a window and submits a join request, without approving anything. */
async function openAndSubmit(plane: FakeControlPlane, owner: Machine, name = "phone") {
  const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
  if (opened.error) throw new Error(opened.error.message);
  const join = await submitJoin(
    { pairing: plane },
    { codeOrUri: opened.data.inviteUri, device: profile(name) },
  );
  if (join.error) throw new Error(join.error.message);
  return { session: opened.data, join: join.data };
}

/** Owner side of the happy path: show the digits, then approve exactly those. */
async function ownerApproves(
  plane: FakeControlPlane,
  owner: Machine,
  session: { sessionId: string; code: string },
  role: "owner" | "runner" | "guest" = "runner",
  confirmedSas?: string,
) {
  const view = await getPendingJoin(
    { pairing: plane },
    { credentials: owner.creds, sessionId: session.sessionId, code: session.code },
  );
  if (view.error) throw new Error(view.error.message);
  return approveJoin(
    { workspaces: plane, pairing: plane, trust: owner.trust },
    {
      credentials: owner.creds,
      sessionId: session.sessionId,
      code: session.code,
      assignedRole: role,
      confirmedSas: confirmedSas ?? (view.data.sas as string),
    },
  );
}

/** Pairs a new device end to end and returns its machine. */
async function pairDevice(
  plane: FakeControlPlane,
  owner: Machine,
  name: string,
  role: "owner" | "runner" | "guest",
): Promise<Machine & { opened: { sessionId: string; code: string } }> {
  const store = new FakeCredentialStore();
  const trust = new FakeTrustStore();
  const { session, join } = await openAndSubmit(plane, owner, name);
  const approved = await ownerApproves(plane, owner, session, role);
  if (approved.error) throw new Error(approved.error.message);
  const claimed = await claimApproval(
    { workspaces: plane, pairing: plane, credentials: store, trust, sleep: async () => {} },
    { join },
  );
  if (claimed.error) throw new Error(claimed.error.message);
  return { store, trust, creds: store.current as LocalCredentials, opened: session };
}

describe("initWorkspace", () => {
  it("creates the workspace, saves owner credentials and sends no secrets", async () => {
    const plane = new FakeControlPlane();
    const { creds } = await makeOwner(plane);
    expect(creds.role).toBe("owner");
    expect(creds.keyVersion).toBe(1);
    expect(plane.devices[0]?.tokenHash).toBe(await hashToken(creds.deviceToken));
    const transcript = plane.transcript();
    for (const secret of [
      creds.workspaceKey,
      creds.deviceToken,
      creds.signPrivateKey,
      creds.exchangePrivateKey,
    ]) {
      expect(transcript).not.toContain(secret as string);
    }
  });

  it("refuses to overwrite existing credentials unless asked", async () => {
    const plane = new FakeControlPlane();
    const { store } = await makeOwner(plane);
    const again = await initWorkspace(
      { workspaces: plane, credentials: store },
      { convexUrl: CONVEX_URL, workspaceName: "other", device: profile("laptop") },
    );
    expect(again.error?.code).toBe("INVALID_INPUT");
  });

  it("refuses a plain-http Convex URL but allows localhost", async () => {
    const plane = new FakeControlPlane();
    const insecure = await initWorkspace(
      { workspaces: plane, credentials: new FakeCredentialStore() },
      { convexUrl: "http://mesh.example.com", workspaceName: "home", device: profile("a") },
    );
    expect(insecure.error?.code).toBe("INVALID_INPUT");
    expect(plane.calls).toHaveLength(0);
    const local = await initWorkspace(
      { workspaces: plane, credentials: new FakeCredentialStore() },
      { convexUrl: "http://127.0.0.1:3210", workspaceName: "home", device: profile("a") },
    );
    expect(local.error).toBeNull();
  });

  it("explains an orphaned workspace when the credentials cannot be saved", async () => {
    const plane = new FakeControlPlane();
    const store = new FakeCredentialStore();
    store.save = async () => ({
      data: null,
      error: { code: "UNAUTHORIZED", message: "disk full" },
    });
    const result = await initWorkspace(
      { workspaces: plane, credentials: store },
      { convexUrl: CONVEX_URL, workspaceName: "home", device: profile("laptop") },
    );
    expect(result.error?.message).toContain("disk full");
    expect(result.error?.message).toContain("could not be saved");
  });
});

describe("invite URIs", () => {
  it("round-trips and tolerates a sloppily typed bare code", () => {
    const code = generatePairingCode();
    const parsed = parseInvite(buildInviteUri({ convexUrl: CONVEX_URL, code }));
    expect(parsed.data).toEqual({ code, convexUrl: CONVEX_URL });
    expect(parseInvite(` ${code.toLowerCase().replace("-", " ")} `).data?.code).toBe(code);
    expect(parseInvite("nope").error?.code).toBe("INVALID_INPUT");
    expect(parseInvite("devmesh://join?c=ABCD-EFGH").error?.code).toBe("INVALID_INPUT");
  });

  it("rejects a non-https Convex URL in the invite, except localhost", () => {
    const code = generatePairingCode();
    for (const convexUrl of ["http://evil.example.com", "http://192.168.0.7:3210"]) {
      const parsed = parseInvite(buildInviteUri({ convexUrl, code }));
      expect(parsed.error?.code).toBe("INVALID_INPUT");
      expect(parsed.error?.message).toContain("https");
    }
    expect(
      parseInvite(buildInviteUri({ convexUrl: "http://localhost:3210", code })).error,
    ).toBeNull();
    expect(
      parseInvite(buildInviteUri({ convexUrl: "http://127.0.0.1:3210", code })).error,
    ).toBeNull();
  });
});

describe("pairing handshake", () => {
  it("completes the happy path between two devices and never leaks plaintext", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const joinerStore = new FakeCredentialStore();
    const joinerTrust = new FakeTrustStore();

    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    expect(opened.error).toBeNull();
    const { code, sessionId, inviteUri } = opened.data as NonNullable<typeof opened.data>;
    expect(inviteUri).toContain("devmesh://join?");
    expect(plane.sessions[0]?.codeHash).not.toContain(code);

    const join = await submitJoin(
      { pairing: plane },
      { codeOrUri: inviteUri, device: profile("phone") },
    );
    const pendingJoin = join.data as NonNullable<typeof join.data>;
    expect(pendingJoin.sas).toMatch(/^\d{4}$/);
    expect(pendingJoin.owner).toEqual({
      deviceId: owner.creds.deviceId,
      name: owner.creds.deviceName,
      signPublicKey: owner.creds.signPublicKey,
    });

    // Owner sees the same SAS, computed independently from its own copy of the
    // code, its own identity and the pending record.
    const view = await getPendingJoin(
      { pairing: plane },
      { credentials: owner.creds, sessionId, code },
    );
    expect(view.data?.status).toBe("pending");
    expect(view.data?.sas).toBe(pendingJoin.sas);

    // The joiner starts polling before the owner approves.
    let approvedOnce = false;
    const claim = await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: joinerStore,
        trust: joinerTrust,
        sleep: async () => {
          if (approvedOnce) return;
          approvedOnce = true;
          const approved = await approveJoin(
            { workspaces: plane, pairing: plane, trust: owner.trust },
            {
              credentials: owner.creds,
              sessionId,
              code,
              assignedRole: "runner",
              confirmedSas: view.data?.sas as string,
            },
          );
          expect(approved.error).toBeNull();
        },
      },
      { join: pendingJoin },
    );
    expect(claim.error).toBeNull();

    const creds = joinerStore.current as LocalCredentials;
    expect(creds.workspaceKey).toBe(owner.creds.workspaceKey);
    expect(creds.role).toBe("runner");
    expect(creds.workspaceId).toBe(owner.creds.workspaceId);
    expect(creds.deviceToken).not.toBe(owner.creds.deviceToken);
    expect(creds.keyVersion).toBe(1);
    expect(plane.devices.find((d) => d.id === creds.deviceId)?.tokenHash).toBe(
      await hashToken(creds.deviceToken),
    );

    // Each side pinned the other from the SAS-verified data.
    expect(owner.trust.pins.get(creds.deviceId)).toMatchObject({
      name: "phone",
      role: "runner",
      signPublicKey: creds.signPublicKey,
      exchangePublicKey: pendingJoin.exchange.publicKey,
    });
    expect(joinerTrust.pins.get(owner.creds.deviceId)).toMatchObject({
      role: "owner",
      signPublicKey: owner.creds.signPublicKey,
    });

    // ackClaim purged the sealed bundle.
    expect(plane.sessions[0]?.encryptedWorkspaceKey).toBeUndefined();
    expect(plane.calls.at(-1)?.method).toBe("ackClaim");

    // Only hashes, public keys and sealed boxes ever reached the port.
    const transcript = plane.transcript();
    for (const secret of [
      owner.creds.workspaceKey,
      owner.creds.deviceToken,
      creds.deviceToken,
      creds.signPrivateKey,
      creds.exchangePrivateKey as string,
      pendingJoin.code,
    ]) {
      expect(transcript).not.toContain(secret);
    }
  });

  it("fails the claim when the owner rejects the request", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { session, join } = await openAndSubmit(plane, owner);
    const rejected = await rejectJoin(
      { pairing: plane },
      { credentials: owner.creds, sessionId: session.sessionId },
    );
    expect(rejected.error).toBeNull();

    const store = new FakeCredentialStore();
    const claim = await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: store,
        trust: new FakeTrustStore(),
        sleep: async () => {},
      },
      { join },
    );
    expect(claim.error?.code).toBe("PAIRING_CLOSED");
    expect(store.saveCount).toBe(0);
  });

  it("rejects a join after the 5-minute window and fails a waiting claim", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { join } = await openAndSubmit(plane, owner);
    plane.now += 5 * 60_000 + 1;
    const store = new FakeCredentialStore();
    const claim = await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: store,
        trust: new FakeTrustStore(),
        sleep: async () => {},
      },
      { join },
    );
    expect(claim.error?.code).toBe("PAIRING_EXPIRED");

    // A late joiner is refused outright.
    const reopened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    plane.now += 5 * 60_000 + 1;
    const late = await submitJoin(
      { pairing: plane },
      {
        codeOrUri: (reopened.data as NonNullable<typeof reopened.data>).inviteUri,
        device: profile("late"),
      },
    );
    expect(late.error?.code).toBe("PAIRING_EXPIRED");
  });

  it("gives up polling with PAIRING_EXPIRED when nobody approves in time", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { join } = await openAndSubmit(plane, owner);
    let sleeps = 0;
    const claim = await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: new FakeCredentialStore(),
        trust: new FakeTrustStore(),
        sleep: async () => {
          sleeps += 1;
        },
      },
      { join, intervalMs: 1000, timeoutMs: 3000 },
    );
    expect(claim.error?.code).toBe("PAIRING_EXPIRED");
    expect(sleeps).toBe(3);
  });

  it("locks the session after 5 wrong codes, even for the real code", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const session = opened.data as NonNullable<typeof opened.data>;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await submitJoin(
        { pairing: plane },
        { codeOrUri: "0000-0000", convexUrl: CONVEX_URL, device: profile("attacker") },
      );
      expect(wrong.error?.code).toBe("PAIRING_CLOSED");
    }
    const real = await submitJoin(
      { pairing: plane },
      { codeOrUri: session.inviteUri, device: profile("phone") },
    );
    expect(real.error?.code).toBe("PAIRING_LOCKED");
  });

  it("rejects malformed codes locally without calling the control plane", async () => {
    const plane = new FakeControlPlane();
    const result = await submitJoin(
      { pairing: plane },
      { codeOrUri: "12", convexUrl: CONVEX_URL, device: profile("x") },
    );
    expect(result.error?.code).toBe("INVALID_INPUT");
    expect(plane.calls).toHaveLength(0);
  });

  it("returns UNAUTHORIZED when a non-owner tries to open, approve or reject", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const runner = await pairDevice(plane, owner, "runner-box", "runner");
    const { session } = await openAndSubmit(plane, owner);

    const before = plane.calls.length;
    const asRunner = { credentials: runner.creds, sessionId: session.sessionId };
    expect((await openPairing({ pairing: plane }, { credentials: runner.creds })).error?.code).toBe(
      "UNAUTHORIZED",
    );
    expect(
      (
        await approveJoin(
          { workspaces: plane, pairing: plane, trust: runner.trust },
          { ...asRunner, code: session.code, assignedRole: "owner", confirmedSas: "0000" },
        )
      ).error?.code,
    ).toBe("UNAUTHORIZED");
    expect((await rejectJoin({ pairing: plane }, asRunner)).error?.code).toBe("UNAUTHORIZED");
    // The local role check short-circuits: nothing was sent.
    expect(plane.calls).toHaveLength(before);

    // A forged local role is still stopped by the control plane.
    const forged = { ...runner.creds, role: "owner" as const };
    const bypass = await approveJoin(
      { workspaces: plane, pairing: plane, trust: runner.trust },
      {
        credentials: forged,
        sessionId: session.sessionId,
        code: session.code,
        assignedRole: "owner",
        confirmedSas: "0000",
      },
    );
    expect(bypass.error?.code).toBe("UNAUTHORIZED");
    expect(plane.sessions.find((s) => s.id === session.sessionId)?.status).toBe("pending");
  });

  it("refuses to approve when nobody is waiting", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const session = opened.data as NonNullable<typeof opened.data>;
    const result = await approveJoin(
      { workspaces: plane, pairing: plane, trust: owner.trust },
      {
        credentials: owner.creds,
        sessionId: session.sessionId,
        code: session.code,
        assignedRole: "runner",
        confirmedSas: "1234",
      },
    );
    expect(result.error?.code).toBe("PAIRING_CLOSED");
  });
});

describe("SAS binds the whole pairing transcript", () => {
  const stored = (plane: FakeControlPlane) => {
    const pending = plane.sessions[0]?.pendingDevice;
    if (!pending) throw new Error("expected pending device");
    return pending;
  };

  const rewrites: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
    ["signPublicKey", async () => (await generateSigningKeypair()).publicKey],
    ["exchangePublicKey", async () => (await generateSigningKeypair()).publicKey],
    ["name", async () => "evil-twin"],
    ["platform", async () => "windows"],
    ["arch", async () => "riscv64"],
    ["tailscaleHost", async () => "attacker.ts.net"],
    ["capabilities", async () => ["gpu", "docker"]],
  ];

  it.each(rewrites)(
    "a rewritten %s after submit changes the owner's digits and blocks approval",
    async (field, replacement) => {
      const plane = new FakeControlPlane();
      const owner = await makeOwner(plane);
      const { session, join } = await openAndSubmit(plane, owner);
      const shown = await getPendingJoin(
        { pairing: plane },
        { credentials: owner.creds, sessionId: session.sessionId, code: session.code },
      );
      expect(shown.data?.sas).toBe(join.sas);

      // A compromised backend rewrites the record after the human saw the digits.
      Object.assign(stored(plane), { [field]: await replacement() });

      const approved = await approveJoin(
        { workspaces: plane, pairing: plane, trust: owner.trust },
        {
          credentials: owner.creds,
          sessionId: session.sessionId,
          code: session.code,
          assignedRole: "runner",
          confirmedSas: shown.data?.sas as string,
        },
      );
      // 1 in 10000 rewrites would collide on the digits; the fixed keys here do not.
      expect(approved.error?.code).toBe("INVALID_SIGNATURE");
      expect(plane.calls.some((call) => call.method === "approve")).toBe(false);
      expect(owner.trust.pins.size).toBe(0);
    },
  );

  it("fails to display digits for a record with undecodable keys", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { session } = await openAndSubmit(plane, owner);
    stored(plane).signPublicKey = "not-a-key";
    const view = await getPendingJoin(
      { pairing: plane },
      { credentials: owner.creds, sessionId: session.sessionId, code: session.code },
    );
    expect(view.error?.code).toBe("INVALID_SIGNATURE");
  });

  it("makes the joiner's digits differ when the backend lies about the owner key", async () => {
    class ForgedOwnerPlane extends FakeControlPlane {
      override async submitRequest(...args: Parameters<FakeControlPlane["submitRequest"]>) {
        const result = await super.submitRequest(...args);
        if (result.error) return result;
        const forged = (await generateSigningKeypair()).publicKey;
        return {
          data: { ...result.data, owner: { ...result.data.owner, signPublicKey: forged } },
          error: null,
        };
      }
    }
    const plane = new ForgedOwnerPlane();
    const owner = await makeOwner(plane);
    const { session, join } = await openAndSubmit(plane, owner);
    const view = await getPendingJoin(
      { pairing: plane },
      { credentials: owner.creds, sessionId: session.sessionId, code: session.code },
    );
    expect(view.data?.sas).not.toBe(join.sas);
  });

  it("rejects a malformed owner key from the control plane", async () => {
    class BrokenOwnerPlane extends FakeControlPlane {
      override async submitRequest(...args: Parameters<FakeControlPlane["submitRequest"]>) {
        const result = await super.submitRequest(...args);
        if (result.error) return result;
        return {
          data: { ...result.data, owner: { ...result.data.owner, signPublicKey: "!!" } },
          error: null,
        };
      }
    }
    const plane = new BrokenOwnerPlane();
    const owner = await makeOwner(plane);
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const join = await submitJoin(
      { pairing: plane },
      {
        codeOrUri: (opened.data as NonNullable<typeof opened.data>).inviteUri,
        device: profile("p"),
      },
    );
    expect(join.error?.code).toBe("INVALID_SIGNATURE");
  });

  it("revokes the device when the created row does not carry the verified keys", async () => {
    class SwappingPlane extends FakeControlPlane {
      override async approve(...args: Parameters<FakeControlPlane["approve"]>) {
        const result = await super.approve(...args);
        if (result.error) return result;
        const row = this.devices.find((d) => d.id === result.data.deviceId);
        if (row) row.signPublicKey = "A".repeat(43);
        return result;
      }
    }
    const plane = new SwappingPlane();
    const owner = await makeOwner(plane);
    const { session } = await openAndSubmit(plane, owner);
    const approved = await ownerApproves(plane, owner, session);
    expect(approved.error?.code).toBe("INVALID_SIGNATURE");
    expect(plane.devices.at(-1)?.revokedAt).toBeDefined();
    expect(owner.trust.pins.size).toBe(0);
  });
});

describe("approval is authenticated by the owner", () => {
  it("rejects an approval bundle signed by anyone but the owner the SAS covered", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { session, join } = await openAndSubmit(plane, owner);

    // The backend knows the joiner's public exchange key and the session id, so it can
    // seal a bundle of its own. It cannot sign it as the owner.
    const attacker = await generateSigningKeypair();
    const box = await sealPayload(
      join.exchange.publicKey,
      JSON.stringify({
        v: 1,
        workspaceKey: generateWorkspaceKey(),
        deviceToken: generateWorkspaceKey(),
        keyVersion: 1,
      }),
      session.sessionId,
    );
    const envelope = await signEnvelope(attacker.privateKey, {
      purpose: "pairing-approval",
      context: session.sessionId,
      keyVersion: 1,
      signerDeviceId: owner.creds.deviceId,
      recipientExchangePublicKey: join.exchange.publicKey,
      box,
    });
    const forgedSession = plane.sessions[0];
    if (!forgedSession) throw new Error("expected session");
    forgedSession.status = "approved";
    forgedSession.assignedRole = "owner";
    forgedSession.deviceId = "dev-forged";
    forgedSession.encryptedWorkspaceKey = serializeEnvelope(envelope);

    const store = new FakeCredentialStore();
    const trust = new FakeTrustStore();
    const claim = await claimApproval(
      { workspaces: plane, pairing: plane, credentials: store, trust, sleep: async () => {} },
      { join },
    );
    expect(claim.error?.code).toBe("INVALID_SIGNATURE");
    expect(store.saveCount).toBe(0);
    expect(trust.pins.size).toBe(0);
  });

  it("rejects an envelope that claims another signer, purpose or session", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { session, join } = await openAndSubmit(plane, owner);
    const approved = await ownerApproves(plane, owner, session);
    expect(approved.error).toBeNull();
    const stored = plane.sessions[0];
    if (!stored?.encryptedWorkspaceKey) throw new Error("expected envelope");
    const original = parseEnvelope(stored.encryptedWorkspaceKey);
    if (!original) throw new Error("expected parsable envelope");

    for (const change of [
      { signerDeviceId: "dev-other" },
      { purpose: "workspace-key-rotation" as const },
      { context: "another-session" },
      { keyVersion: 7 },
    ]) {
      stored.encryptedWorkspaceKey = serializeEnvelope({ ...original, ...change });
      const store = new FakeCredentialStore();
      const claim = await claimApproval(
        {
          workspaces: plane,
          pairing: plane,
          credentials: store,
          trust: new FakeTrustStore(),
          sleep: async () => {},
        },
        { join },
      );
      expect(claim.error?.code).toBe("INVALID_SIGNATURE");
      expect(store.saveCount).toBe(0);
    }
  });

  it("does not let a tampered sealed bundle become credentials", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { session, join } = await openAndSubmit(plane, owner);
    await ownerApproves(plane, owner, session);
    const stored = plane.sessions[0];
    if (!stored?.encryptedWorkspaceKey) throw new Error("expected sealed bundle");
    const envelope = JSON.parse(stored.encryptedWorkspaceKey) as { box: { ciphertext: string } };
    envelope.box.ciphertext = `${envelope.box.ciphertext.slice(0, -2)}AA`;
    stored.encryptedWorkspaceKey = JSON.stringify(envelope);

    const store = new FakeCredentialStore();
    const claim = await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: store,
        trust: new FakeTrustStore(),
        sleep: async () => {},
      },
      { join },
    );
    // The signature covers the ciphertext, so the edit is caught before decryption.
    expect(claim.error?.code).toBe("INVALID_SIGNATURE");
    expect(store.saveCount).toBe(0);
  });

  it("refuses to approve while this device holds a stale workspace key", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { session } = await openAndSubmit(plane, owner);
    // Another owner rotated the key; this device is still on version 1.
    const auth = {
      workspaceId: owner.creds.workspaceId,
      tokenHash: await hashToken(owner.creds.deviceToken),
    };
    await plane.rotateWorkspaceKey(auth, []);

    const result = await ownerApproves(plane, owner, session);
    expect(result.error?.code).toBe("INVALID_INPUT");
    expect(result.error?.message).toContain("dev-mesh sync-key");
    expect(plane.calls.some((call) => call.method === "approve")).toBe(false);
  });

  it("keeps valid credentials and says so when the claim cannot be confirmed", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { session, join } = await openAndSubmit(plane, owner);
    await ownerApproves(plane, owner, session);

    plane.ackFailures = 3;
    const store = new FakeCredentialStore();
    const claim = await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: store,
        trust: new FakeTrustStore(),
        sleep: async () => {},
      },
      { join },
    );
    expect(claim.error?.message).toContain("credentials were saved");
    expect(store.current).not.toBeNull();
    expect(plane.calls.filter((c) => c.method === "ackClaim")).toHaveLength(3);
  });

  it("retries the confirmation after a transient failure", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const { session, join } = await openAndSubmit(plane, owner);
    await ownerApproves(plane, owner, session);

    plane.ackFailures = 1;
    const claim = await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: new FakeCredentialStore(),
        trust: new FakeTrustStore(),
        sleep: async () => {},
      },
      { join },
    );
    expect(claim.error).toBeNull();
  });
});

describe("revokeDevice and rotateWorkspaceKey", () => {
  it("blocks a revoked device immediately, including for owner-role devices", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const second = await pairDevice(plane, owner, "second-owner", "owner");

    const revoked = await revokeDevice(
      { workspaces: plane },
      { credentials: owner.creds, deviceId: second.creds.deviceId },
    );
    expect(revoked.error).toBeNull();

    const attempt = await openPairing({ pairing: plane }, { credentials: second.creds });
    expect(attempt.error?.code).toBe("DEVICE_REVOKED");
  });

  it("refuses to revoke from a non-owner or to revoke itself", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const guest = await pairDevice(plane, owner, "guest", "guest");
    const byGuest = await revokeDevice(
      { workspaces: plane },
      { credentials: guest.creds, deviceId: owner.creds.deviceId },
    );
    expect(byGuest.error?.code).toBe("UNAUTHORIZED");
    const self = await revokeDevice(
      { workspaces: plane },
      { credentials: owner.creds, deviceId: owner.creds.deviceId },
    );
    expect(self.error?.code).toBe("INVALID_INPUT");
  });

  it("re-seals the new key to every other non-revoked device and excludes the revoked one", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const runner = await pairDevice(plane, owner, "runner", "runner");
    const other = await pairDevice(plane, owner, "other", "runner");
    const lost = await pairDevice(plane, owner, "lost-phone", "guest");
    await revokeDevice(
      { workspaces: plane },
      { credentials: owner.creds, deviceId: lost.creds.deviceId },
    );
    const oldKey = owner.creds.workspaceKey;

    const rotated = await rotateWorkspaceKey(
      { workspaces: plane, credentials: owner.store, trust: owner.trust },
      { credentials: owner.creds },
    );
    expect(rotated.data?.keyVersion).toBe(2);
    expect([...(rotated.data?.deviceIds ?? [])].sort()).toEqual(
      [runner.creds.deviceId, other.creds.deviceId].sort(),
    );

    const sealed = plane.rotations[0] ?? [];
    expect(sealed.map((s) => s.deviceId)).not.toContain(lost.creds.deviceId);
    expect(sealed).toHaveLength(2);

    // The owner persisted the new key locally.
    const updated = owner.store.current as LocalCredentials;
    expect(updated.keyVersion).toBe(2);
    expect(updated.workspaceKey).not.toBe(oldKey);

    // The runner can open its own box (and only its own), yielding the same new key.
    const forRunner = sealed.find((s) => s.deviceId === runner.creds.deviceId);
    const opened = await openSealedWorkspaceKey({
      credentials: runner.creds,
      trust: runner.trust,
      encryptedWorkspaceKey: forRunner?.encryptedWorkspaceKey ?? "",
      keyVersion: 2,
    });
    expect(opened.data).toBe(updated.workspaceKey);
    const forOther = sealed.find((s) => s.deviceId === other.creds.deviceId);
    const crossed = await openSealedWorkspaceKey({
      credentials: runner.creds,
      trust: runner.trust,
      encryptedWorkspaceKey: forOther?.encryptedWorkspaceKey ?? "",
      keyVersion: 2,
    });
    expect(crossed.error?.code).toBe("DECRYPT_FAILED");

    // No plaintext key reached the control plane.
    const transcript = plane.transcript();
    expect(transcript).not.toContain(updated.workspaceKey);
    expect(transcript).not.toContain(oldKey);
  });

  it("refuses to rotate from a non-owner", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const runner = await pairDevice(plane, owner, "runner", "runner");
    const result = await rotateWorkspaceKey(
      { workspaces: plane, credentials: runner.store, trust: runner.trust },
      { credentials: runner.creds },
    );
    expect(result.error?.code).toBe("UNAUTHORIZED");
    expect(plane.rotations).toHaveLength(0);
  });

  it("fails without side effects when an active device has no exchange key", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const runner = await pairDevice(plane, owner, "runner", "runner");
    const row = plane.devices.find((d) => d.id === runner.creds.deviceId);
    if (!row) throw new Error("expected device row");
    delete row.exchangePublicKey;
    const result = await rotateWorkspaceKey(
      { workspaces: plane, credentials: owner.store, trust: owner.trust },
      { credentials: owner.creds },
    );
    expect(result.error?.code).toBe("INVALID_INPUT");
    expect(plane.rotations).toHaveLength(0);
  });

  it("refuses to seal to a device the control plane injected", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    await pairDevice(plane, owner, "runner", "runner");
    // A compromised backend adds an active device with an exchange key it controls.
    plane.devices.push({
      id: "dev-injected",
      workspaceId: owner.creds.workspaceId,
      name: "totally-legit",
      role: "runner",
      platform: "linux",
      capabilities: [],
      signPublicKey: (await generateSigningKeypair()).publicKey,
      exchangePublicKey: (await generateSigningKeypair()).publicKey,
      keyVersion: 1,
      createdAt: plane.now,
    });
    const result = await rotateWorkspaceKey(
      { workspaces: plane, credentials: owner.store, trust: owner.trust },
      { credentials: owner.creds },
    );
    expect(result.error?.code).toBe("INVALID_INPUT");
    expect(result.error?.message).toContain("never verified");
    expect(result.error?.message).toContain("totally-legit");
    expect(plane.rotations).toHaveLength(0);
    expect(owner.store.current?.keyVersion).toBe(1);
  });

  it("refuses to rotate when a paired device now presents different keys", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const runner = await pairDevice(plane, owner, "runner", "runner");
    const row = plane.devices.find((d) => d.id === runner.creds.deviceId);
    if (!row) throw new Error("expected device row");
    row.exchangePublicKey = (await generateSigningKeypair()).publicKey;
    const result = await rotateWorkspaceKey(
      { workspaces: plane, credentials: owner.store, trust: owner.trust },
      { credentials: owner.creds },
    );
    expect(result.error?.code).toBe("INVALID_INPUT");
    expect(result.error?.message).toContain("different keys");
    expect(plane.rotations).toHaveLength(0);
  });
});

describe("receiving a rotated key", () => {
  async function rotated() {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const runner = await pairDevice(plane, owner, "runner", "runner");
    const result = await rotateWorkspaceKey(
      { workspaces: plane, credentials: owner.store, trust: owner.trust },
      { credentials: owner.creds },
    );
    expect(result.error).toBeNull();
    const sealed = (plane.rotations[0] ?? []).find((s) => s.deviceId === runner.creds.deviceId);
    return { plane, owner, runner, encrypted: sealed?.encryptedWorkspaceKey ?? "" };
  }

  it("rejects a key sealed and signed by someone who is not a pinned owner", async () => {
    const { runner } = await rotated();
    const attacker = await generateSigningKeypair();
    const context = workspaceKeyRotationContext(runner.creds.workspaceId, runner.creds.deviceId, 2);
    const ownExchange = await deriveExchangePublicKey(runner.creds.exchangePrivateKey as string);
    const box = await sealPayload(ownExchange, generateWorkspaceKey(), context);
    const forged = await signEnvelope(attacker.privateKey, {
      purpose: "workspace-key-rotation",
      context,
      keyVersion: 2,
      signerDeviceId: runner.creds.deviceId,
      recipientExchangePublicKey: ownExchange,
      box,
    });
    const result = await openSealedWorkspaceKey({
      credentials: runner.creds,
      trust: runner.trust,
      encryptedWorkspaceKey: serializeEnvelope(forged),
      keyVersion: 2,
    });
    expect(result.error?.code).toBe("INVALID_SIGNATURE");

    // Naming the real owner as signer does not help: the signature fails against its pin.
    const impersonating = {
      ...forged,
      signerDeviceId: runner.trust.pins.keys().next().value as string,
    };
    const second = await openSealedWorkspaceKey({
      credentials: runner.creds,
      trust: runner.trust,
      encryptedWorkspaceKey: serializeEnvelope(impersonating),
      keyVersion: 2,
    });
    expect(second.error?.code).toBe("INVALID_SIGNATURE");
  });

  it("rejects a replayed or downgraded key version", async () => {
    const { runner, encrypted } = await rotated();
    const alreadyAtTwo = { ...runner.creds, keyVersion: 2 };
    for (const held of [alreadyAtTwo, { ...runner.creds, keyVersion: 5 }]) {
      const result = await openSealedWorkspaceKey({
        credentials: held,
        trust: runner.trust,
        encryptedWorkspaceKey: encrypted,
        keyVersion: 2,
      });
      expect(result.error?.code).toBe("DECRYPT_FAILED");
      expect(result.error?.message).toContain("replay or downgrade");
    }
  });

  it("rejects an envelope whose signed version or recipient was altered", async () => {
    const { runner, encrypted } = await rotated();
    const envelope = parseEnvelope(encrypted);
    if (!envelope) throw new Error("expected envelope");
    const other = (await generateSigningKeypair()).publicKey;
    for (const altered of [
      { ...envelope, keyVersion: 3 },
      { ...envelope, recipientExchangePublicKey: other },
    ]) {
      const result = await openSealedWorkspaceKey({
        credentials: runner.creds,
        trust: runner.trust,
        encryptedWorkspaceKey: serializeEnvelope(altered),
        keyVersion: 2,
      });
      expect(result.error).not.toBeNull();
    }
  });
});
