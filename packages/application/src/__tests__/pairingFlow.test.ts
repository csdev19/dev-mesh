import { describe, expect, it } from "vitest";
import { generatePairingCode, hashToken } from "@dev-mesh/crypto";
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
  type DeviceProfile,
} from "../useCases";
import { FakeControlPlane, FakeCredentialStore } from "./mocks/fakeControlPlane";

const CONVEX_URL = "https://example-123.convex.cloud";
const profile = (name: string): DeviceProfile => ({ name, platform: "linux", capabilities: [] });

async function makeOwner(plane: FakeControlPlane) {
  const store = new FakeCredentialStore();
  const init = await initWorkspace(
    { workspaces: plane, credentials: store },
    { convexUrl: CONVEX_URL, workspaceName: "home", device: profile("laptop") },
  );
  expect(init.error).toBeNull();
  return { store, creds: store.current as LocalCredentials };
}

/** Pairs a new device end to end and returns its stored credentials. */
async function pairDevice(
  plane: FakeControlPlane,
  owner: LocalCredentials,
  name: string,
  role: "owner" | "runner" | "guest",
) {
  const store = new FakeCredentialStore();
  const opened = await openPairing({ pairing: plane }, { credentials: owner });
  if (opened.error) throw new Error(opened.error.message);
  const join = await submitJoin(
    { pairing: plane },
    { codeOrUri: opened.data.inviteUri, device: profile(name) },
  );
  if (join.error) throw new Error(join.error.message);
  const approved = await approveJoin(
    { workspaces: plane, pairing: plane },
    {
      credentials: owner,
      sessionId: opened.data.sessionId,
      code: opened.data.code,
      assignedRole: role,
    },
  );
  if (approved.error) throw new Error(approved.error.message);
  const claimed = await claimApproval(
    { workspaces: plane, pairing: plane, credentials: store, sleep: async () => {} },
    { join: join.data },
  );
  if (claimed.error) throw new Error(claimed.error.message);
  return { store, creds: store.current as LocalCredentials, opened: opened.data };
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
});

describe("pairing handshake", () => {
  it("completes the happy path between two devices and never leaks plaintext", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const joinerStore = new FakeCredentialStore();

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

    // Owner sees the same SAS, computed independently from its own copy of the code.
    const view = await getPendingJoin(
      { pairing: plane },
      { credentials: owner.creds, sessionId, code },
    );
    expect(view.data?.status).toBe("pending");
    expect(view.data?.sas).toBe(pendingJoin.sas);
    expect(view.data?.sasMatches).toBe(true);

    // The joiner starts polling before the owner approves.
    let approvedOnce = false;
    const claim = await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: joinerStore,
        sleep: async () => {
          if (approvedOnce) return;
          approvedOnce = true;
          const approved = await approveJoin(
            { workspaces: plane, pairing: plane },
            { credentials: owner.creds, sessionId, code, assignedRole: "runner" },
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
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const session = opened.data as NonNullable<typeof opened.data>;
    const join = await submitJoin(
      { pairing: plane },
      { codeOrUri: session.code, convexUrl: CONVEX_URL, device: profile("phone") },
    );
    const rejected = await rejectJoin(
      { pairing: plane },
      { credentials: owner.creds, sessionId: session.sessionId },
    );
    expect(rejected.error).toBeNull();

    const store = new FakeCredentialStore();
    const claim = await claimApproval(
      { workspaces: plane, pairing: plane, credentials: store, sleep: async () => {} },
      { join: join.data as NonNullable<typeof join.data> },
    );
    expect(claim.error?.code).toBe("PAIRING_CLOSED");
    expect(store.saveCount).toBe(0);
  });

  it("rejects a join after the 5-minute window and fails a waiting claim", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const session = opened.data as NonNullable<typeof opened.data>;

    // A joiner that submitted in time, then the window closes before approval.
    const join = await submitJoin(
      { pairing: plane },
      { codeOrUri: session.inviteUri, device: profile("phone") },
    );
    plane.now += 5 * 60_000 + 1;
    const store = new FakeCredentialStore();
    const claim = await claimApproval(
      { workspaces: plane, pairing: plane, credentials: store, sleep: async () => {} },
      { join: join.data as NonNullable<typeof join.data> },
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
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const join = await submitJoin(
      { pairing: plane },
      {
        codeOrUri: (opened.data as NonNullable<typeof opened.data>).inviteUri,
        device: profile("phone"),
      },
    );
    let sleeps = 0;
    const claim = await claimApproval(
      {
        workspaces: plane,
        pairing: plane,
        credentials: new FakeCredentialStore(),
        sleep: async () => {
          sleeps += 1;
        },
      },
      { join: join.data as NonNullable<typeof join.data>, intervalMs: 1000, timeoutMs: 3000 },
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
    const runner = await pairDevice(plane, owner.creds, "runner-box", "runner");
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const session = opened.data as NonNullable<typeof opened.data>;
    const join = await submitJoin(
      { pairing: plane },
      { codeOrUri: session.inviteUri, device: profile("phone") },
    );
    expect(join.error).toBeNull();

    const before = plane.calls.length;
    const asRunner = { credentials: runner.creds, sessionId: session.sessionId };
    expect((await openPairing({ pairing: plane }, { credentials: runner.creds })).error?.code).toBe(
      "UNAUTHORIZED",
    );
    expect(
      (
        await approveJoin(
          { workspaces: plane, pairing: plane },
          { ...asRunner, code: session.code, assignedRole: "owner" },
        )
      ).error?.code,
    ).toBe("UNAUTHORIZED");
    expect((await rejectJoin({ pairing: plane }, asRunner)).error?.code).toBe("UNAUTHORIZED");
    // The local role check short-circuits: nothing was sent.
    expect(plane.calls).toHaveLength(before);

    // A forged local role is still stopped by the control plane.
    const forged = { ...runner.creds, role: "owner" as const };
    const bypass = await approveJoin(
      { workspaces: plane, pairing: plane },
      {
        credentials: forged,
        sessionId: session.sessionId,
        code: session.code,
        assignedRole: "owner",
      },
    );
    expect(bypass.error?.code).toBe("UNAUTHORIZED");
    expect(plane.sessions.find((s) => s.id === session.sessionId)?.status).toBe("pending");
  });

  it("refuses to approve when the stored request no longer matches its SAS", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const session = opened.data as NonNullable<typeof opened.data>;
    await submitJoin(
      { pairing: plane },
      { codeOrUri: session.inviteUri, device: profile("phone") },
    );

    // A compromised backend swaps in its own exchange key.
    const stored = plane.sessions[0]?.pendingDevice;
    if (!stored) throw new Error("expected pending device");
    stored.exchangePublicKey = "A".repeat(43);

    const result = await approveJoin(
      { workspaces: plane, pairing: plane },
      {
        credentials: owner.creds,
        sessionId: session.sessionId,
        code: session.code,
        assignedRole: "runner",
      },
    );
    expect(result.error?.code).toBe("INVALID_SIGNATURE");
    expect(plane.calls.some((call) => call.method === "approve")).toBe(false);
  });

  it("refuses to approve when nobody is waiting", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const session = opened.data as NonNullable<typeof opened.data>;
    const result = await approveJoin(
      { workspaces: plane, pairing: plane },
      {
        credentials: owner.creds,
        sessionId: session.sessionId,
        code: session.code,
        assignedRole: "runner",
      },
    );
    expect(result.error?.code).toBe("PAIRING_CLOSED");
  });

  it("does not let a tampered sealed bundle become credentials", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const opened = await openPairing({ pairing: plane }, { credentials: owner.creds });
    const session = opened.data as NonNullable<typeof opened.data>;
    const join = await submitJoin(
      { pairing: plane },
      { codeOrUri: session.inviteUri, device: profile("phone") },
    );
    await approveJoin(
      { workspaces: plane, pairing: plane },
      {
        credentials: owner.creds,
        sessionId: session.sessionId,
        code: session.code,
        assignedRole: "runner",
      },
    );
    const stored = plane.sessions[0];
    if (!stored?.encryptedWorkspaceKey) throw new Error("expected sealed bundle");
    const box = JSON.parse(stored.encryptedWorkspaceKey) as { ciphertext: string };
    box.ciphertext = `${box.ciphertext.slice(0, -2)}AA`;
    stored.encryptedWorkspaceKey = JSON.stringify(box);

    const store = new FakeCredentialStore();
    const claim = await claimApproval(
      { workspaces: plane, pairing: plane, credentials: store, sleep: async () => {} },
      { join: join.data as NonNullable<typeof join.data> },
    );
    expect(claim.error?.code).toBe("DECRYPT_FAILED");
    expect(store.saveCount).toBe(0);
  });
});

describe("revokeDevice and rotateWorkspaceKey", () => {
  it("blocks a revoked device immediately, including for owner-role devices", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const second = await pairDevice(plane, owner.creds, "second-owner", "owner");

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
    const guest = await pairDevice(plane, owner.creds, "guest", "guest");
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

  it("re-seals the new key to every non-revoked device and excludes the revoked one", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const runner = await pairDevice(plane, owner.creds, "runner", "runner");
    const lost = await pairDevice(plane, owner.creds, "lost-phone", "guest");
    await revokeDevice(
      { workspaces: plane },
      { credentials: owner.creds, deviceId: lost.creds.deviceId },
    );
    const oldKey = owner.creds.workspaceKey;

    const rotated = await rotateWorkspaceKey(
      { workspaces: plane, credentials: owner.store },
      { credentials: owner.creds },
    );
    expect(rotated.data?.keyVersion).toBe(2);
    expect([...(rotated.data?.deviceIds ?? [])].sort()).toEqual(
      [owner.creds.deviceId, runner.creds.deviceId].sort(),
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
      encryptedWorkspaceKey: forRunner?.encryptedWorkspaceKey ?? "",
      keyVersion: 2,
    });
    expect(opened.data).toBe(updated.workspaceKey);
    const forOwner = sealed.find((s) => s.deviceId === owner.creds.deviceId);
    const crossed = await openSealedWorkspaceKey({
      credentials: runner.creds,
      encryptedWorkspaceKey: forOwner?.encryptedWorkspaceKey ?? "",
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
    const runner = await pairDevice(plane, owner.creds, "runner", "runner");
    const result = await rotateWorkspaceKey(
      { workspaces: plane, credentials: runner.store },
      { credentials: runner.creds },
    );
    expect(result.error?.code).toBe("UNAUTHORIZED");
    expect(plane.rotations).toHaveLength(0);
  });

  it("fails without side effects when an active device has no exchange key", async () => {
    const plane = new FakeControlPlane();
    const owner = await makeOwner(plane);
    const runner = await pairDevice(plane, owner.creds, "runner", "runner");
    const row = plane.devices.find((d) => d.id === runner.creds.deviceId);
    if (!row) throw new Error("expected device row");
    delete row.exchangePublicKey;
    const result = await rotateWorkspaceKey(
      { workspaces: plane, credentials: owner.store },
      { credentials: owner.creds },
    );
    expect(result.error?.code).toBe("INVALID_INPUT");
    expect(plane.rotations).toHaveLength(0);
  });
});
