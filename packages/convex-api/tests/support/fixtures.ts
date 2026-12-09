import { api } from "../../convex/_generated/api";
import type { Backend } from "./backend";

/** Deterministic stand-ins for the hashes the real client sends. */
export function hex(seed: string): string {
  let out = "";
  let n = 0;
  for (const ch of seed) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  while (out.length < 64) {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    out += n.toString(16).padStart(8, "0");
  }
  return out.slice(0, 64);
}

export const deviceInfo = (name: string) => ({
  name,
  platform: "linux" as const,
  arch: "x86_64",
  capabilities: ["docker"],
  signPublicKey: "c2lnbi1rZXk",
  exchangePublicKey: "ZXhjaGFuZ2Uta2V5",
});

export interface Ctx {
  workspaceId: string;
  tokenHash: string;
  deviceId: string;
}

/** The two fields every authenticated call carries. */
export function auth(ctx: Pick<Ctx, "workspaceId" | "tokenHash">) {
  return { workspaceId: ctx.workspaceId, tokenHash: ctx.tokenHash };
}

export async function createWorkspace(t: Backend, label = "a"): Promise<Ctx> {
  const tokenHash = hex(`owner-token-${label}`);
  const result = await t.mutation(api.workspaces.create, {
    workspaceHash: hex(`workspace-${label}`),
    name: "Personal Mesh",
    device: deviceInfo("owner-box"),
    tokenHash,
  });
  if (result.error !== null) throw new Error(result.error.message);
  return { workspaceId: result.data.workspace.id, tokenHash, deviceId: result.data.device.id };
}

export interface Joined extends Ctx {
  sessionId: string;
  codeHash: string;
}

/** Opens a session as `owner`, joins with a pending device, and returns the ids. */
export async function openAndJoin(t: Backend, owner: Ctx, label = "x"): Promise<Joined> {
  const codeHash = hex(`code-${label}`);
  const opened = await t.mutation(api.pairingSessions.open, {
    workspaceId: owner.workspaceId,
    tokenHash: owner.tokenHash,
    codeHash,
  });
  if (opened.error !== null) throw new Error(opened.error.message);
  const submitted = await t.mutation(api.pairingSessions.submitRequest, {
    codeHash,
    device: { ...deviceInfo(`joiner-${label}`) },
  });
  if (submitted.error !== null) throw new Error(submitted.error.message);
  return {
    workspaceId: owner.workspaceId,
    tokenHash: hex(`issued-${label}`),
    deviceId: "",
    sessionId: opened.data.sessionId,
    codeHash,
  };
}

export async function approve(
  t: Backend,
  owner: Ctx,
  joined: Joined,
  role: "owner" | "runner" | "guest" = "runner",
) {
  return t.mutation(api.pairingSessions.approve, {
    workspaceId: owner.workspaceId,
    tokenHash: owner.tokenHash,
    sessionId: joined.sessionId,
    assignedRole: role,
    encryptedWorkspaceKey: JSON.stringify({ version: 1, ciphertext: "sealed-bytes" }),
    issuedTokenHash: joined.tokenHash,
  });
}

/** Pairs a device with `role` through the real pairing flow and returns its credentials. */
export async function pairDevice(
  t: Backend,
  owner: Ctx,
  role: "owner" | "runner" | "guest",
  label: string,
): Promise<Ctx> {
  const joined = await openAndJoin(t, owner, label);
  const approved = await approve(t, owner, joined, role);
  if (approved.error !== null) throw new Error(approved.error.message);
  // An unacknowledged claim is purged and its device revoked after 60 s.
  const acked = await t.mutation(api.pairingSessions.ackClaim, {
    sessionId: joined.sessionId,
    codeHash: joined.codeHash,
  });
  if (acked.error !== null) throw new Error(acked.error.message);
  return {
    workspaceId: owner.workspaceId,
    tokenHash: joined.tokenHash,
    deviceId: approved.data.deviceId,
  };
}

/** A syntactically valid encrypted payload (the server never decrypts). */
export function sealedPayload(seed = "item") {
  return {
    ciphertext: `Y2lwaGVy${seed.replace(/[^A-Za-z0-9_-]/g, "")}`,
    nonce: "bm9uY2Utbm9uY2U1".slice(0, 16),
    keyVersion: 1,
    kind: "note" as const,
  };
}
