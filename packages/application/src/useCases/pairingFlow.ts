import {
  deriveSasCode,
  generateDeviceToken,
  generateExchangeKeypair,
  generatePairingCode,
  generateSigningKeypair,
  hashPairingCode,
  hashToken,
  openPayload,
  sealPayload,
  type KeypairStrings,
} from "@dev-mesh/crypto";
import { createMeshError } from "@dev-mesh/domain/errors";
import type {
  ICredentialStore,
  IPairingPort,
  IWorkspaceStore,
} from "@dev-mesh/domain/repositories";
import {
  Base64UrlSchema,
  DeviceRoleSchema,
  LocalCredentialsSchema,
  PAIRING_INVITE_VERSION,
  PairingInvitePayloadSchema,
  PendingDeviceSchema,
  normalizePairingCode,
} from "@dev-mesh/domain/schemas";
import type {
  CreateDeviceInput,
  DeviceRole,
  LocalCredentials,
  PairingStatus,
  PendingDevice,
} from "@dev-mesh/domain/schemas";
import { z } from "zod";
import {
  authOf,
  fail,
  invalid,
  ok,
  parseDeviceProfile,
  parseSealedBox,
  requireOwner,
  serializeSealedBox,
  type AppResult,
  type DeviceProfile,
} from "./shared";

/** Content of the box carried in `encryptedWorkspaceKey` on approval. */
const ApprovalBundleSchema = z.object({
  v: z.literal(1),
  workspaceKey: Base64UrlSchema,
  deviceToken: Base64UrlSchema,
  keyVersion: z.number().int().positive(),
});

// ---------------------------------------------------------------------------
// Invite URIs
// ---------------------------------------------------------------------------

export interface ParsedInvite {
  /** Normalized `XXXX-XXXX`. */
  readonly code: string;
  /** Present only when the input was a full `devmesh://join` URI. */
  readonly convexUrl: string | undefined;
}

/** Builds the QR / deep-link payload: `devmesh://join?c=<code>&u=<convexUrl>&v=1`. */
export function buildInviteUri(payload: { convexUrl: string; code: string }): string {
  const params = new URLSearchParams({
    c: payload.code,
    u: payload.convexUrl,
    v: String(PAIRING_INVITE_VERSION),
  });
  return `devmesh://join?${params.toString()}`;
}

/** Accepts a `devmesh://join?...` URI or a bare (even sloppily typed) code. */
export function parseInvite(input: string): AppResult<ParsedInvite> {
  const raw = input.trim();
  if (raw.toLowerCase().startsWith("devmesh://")) {
    const query = raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : "";
    const params = new URLSearchParams(query);
    const code = normalizePairingCode(params.get("c") ?? "");
    const version = Number(params.get("v") ?? PAIRING_INVITE_VERSION);
    const parsed = PairingInvitePayloadSchema.safeParse({
      convexUrl: params.get("u"),
      code,
      version,
    });
    return parsed.success
      ? ok({ code: parsed.data.code, convexUrl: parsed.data.convexUrl })
      : invalid("Invalid or unsupported invite link");
  }
  const code = normalizePairingCode(raw);
  return code === null
    ? invalid("Invalid pairing code; expected XXXX-XXXX")
    : ok({ code, convexUrl: undefined });
}

// ---------------------------------------------------------------------------
// Owner side: openPairing
// ---------------------------------------------------------------------------

export interface OpenPairingDeps {
  readonly pairing: IPairingPort;
}

export interface OpenPairingInput {
  readonly credentials: LocalCredentials;
}

export interface OpenPairingOutput {
  readonly sessionId: string;
  readonly expiresAt: number;
  /** Plaintext code to show once on screen. Only its hash was sent. */
  readonly code: string;
  readonly inviteUri: string;
}

/** Owner-only. Opens the 5-minute pairing window and returns the code and invite URI. */
export async function openPairing(
  deps: OpenPairingDeps,
  input: OpenPairingInput,
): Promise<AppResult<OpenPairingOutput>> {
  const owner = requireOwner(input.credentials);
  if (owner.error) return fail(owner.error);

  const code = generatePairingCode();
  const codeHash = await hashPairingCode(code);
  if (codeHash === null) return invalid("Generated an unusable pairing code");

  const opened = await deps.pairing.open(await authOf(input.credentials), { codeHash });
  if (opened.error) return fail(opened.error);

  return ok({
    sessionId: opened.data.sessionId,
    expiresAt: opened.data.expiresAt,
    code,
    inviteUri: buildInviteUri({ convexUrl: input.credentials.convexUrl, code }),
  });
}

// ---------------------------------------------------------------------------
// Joining side: submitJoin
// ---------------------------------------------------------------------------

export interface SubmitJoinDeps {
  readonly pairing: IPairingPort;
}

export interface SubmitJoinInput {
  /** `devmesh://join?...` URI or a typed code. */
  readonly codeOrUri: string;
  /** Required unless `codeOrUri` is a full URI (which carries its own URL). */
  readonly convexUrl?: string;
  readonly device: DeviceProfile;
}

/**
 * In-memory state of a join attempt. Holds private keys: keep it in process
 * memory, hand it to {@link claimApproval}, never log or persist it.
 */
export interface PendingJoin {
  readonly convexUrl: string;
  readonly code: string;
  readonly codeHash: string;
  readonly sessionId: string;
  /** 4-digit string to display; the owner sees the same digits. */
  readonly sas: string;
  readonly device: CreateDeviceInput;
  readonly signing: KeypairStrings;
  readonly exchange: KeypairStrings;
}

/** Validates the code, generates the device keys and registers a pending request. */
export async function submitJoin(
  deps: SubmitJoinDeps,
  input: SubmitJoinInput,
): Promise<AppResult<PendingJoin>> {
  const invite = parseInvite(input.codeOrUri);
  if (invite.error) return fail(invite.error);
  const urlCandidate = invite.data.convexUrl ?? input.convexUrl;
  const url = PairingInvitePayloadSchema.shape.convexUrl.safeParse(urlCandidate);
  if (!url.success) return invalid("A Convex URL is required to join");

  const codeHash = await hashPairingCode(invite.data.code);
  if (codeHash === null) return invalid("Invalid pairing code; expected XXXX-XXXX");

  const [signing, exchange] = await Promise.all([
    generateSigningKeypair(),
    generateExchangeKeypair(),
  ]);
  const sas = await deriveSasCode(invite.data.code, exchange.publicKey);

  const profile = parseDeviceProfile(input.device, {
    signPublicKey: signing.publicKey,
    exchangePublicKey: exchange.publicKey,
  });
  if (profile.error) return fail(profile.error);
  const pending = PendingDeviceSchema.safeParse({ ...profile.data, sasCode: sas });
  if (!pending.success) return invalid(`Invalid pending device: ${pending.error.message}`);

  const submitted = await deps.pairing.submitRequest({ codeHash, device: pending.data });
  if (submitted.error) return fail(submitted.error);

  return ok({
    convexUrl: url.data,
    code: invite.data.code,
    codeHash,
    sessionId: submitted.data.sessionId,
    sas,
    device: profile.data,
    signing,
    exchange,
  });
}

// ---------------------------------------------------------------------------
// Owner side: getPendingJoin, approveJoin, rejectJoin
// ---------------------------------------------------------------------------

export interface GetPendingJoinDeps {
  readonly pairing: IPairingPort;
}

export interface GetPendingJoinInput {
  readonly credentials: LocalCredentials;
  readonly sessionId: string;
  /** The plaintext code returned by {@link openPairing}. */
  readonly code: string;
}

export interface PendingJoinView {
  readonly status: PairingStatus;
  readonly pendingDevice: PendingDevice | null;
  /**
   * SAS computed locally by the owner from its own copy of the code and the
   * pending device's exchange key. Display this one, not the server's.
   */
  readonly sas: string | null;
  /** False means the stored request was altered after the joiner computed its SAS. */
  readonly sasMatches: boolean | null;
}

/** Owner-only. Poll this until `pendingDevice` appears, then show `sas` for human comparison. */
export async function getPendingJoin(
  deps: GetPendingJoinDeps,
  input: GetPendingJoinInput,
): Promise<AppResult<PendingJoinView>> {
  const owner = requireOwner(input.credentials);
  if (owner.error) return fail(owner.error);
  const code = normalizePairingCode(input.code);
  if (code === null) return invalid("Invalid pairing code; expected XXXX-XXXX");

  const pending = await deps.pairing.getPending(await authOf(input.credentials), input.sessionId);
  if (pending.error) return fail(pending.error);
  const { status, pendingDevice } = pending.data;
  if (pendingDevice === null) {
    return ok({ status, pendingDevice: null, sas: null, sasMatches: null });
  }
  const sas = await deriveSasCode(code, pendingDevice.exchangePublicKey);
  return ok({ status, pendingDevice, sas, sasMatches: sas === pendingDevice.sasCode });
}

export interface ApproveJoinDeps {
  readonly workspaces: IWorkspaceStore;
  readonly pairing: IPairingPort;
}

export interface ApproveJoinInput {
  readonly credentials: LocalCredentials;
  readonly sessionId: string;
  readonly code: string;
  readonly assignedRole: DeviceRole;
}

export interface ApproveJoinOutput {
  readonly sessionId: string;
  readonly assignedRole: DeviceRole;
  readonly deviceName: string;
}

/**
 * Owner-only. Call after the human compared the SAS. Re-checks the SAS against
 * the pending request, issues a fresh `deviceToken`, seals `{workspaceKey,
 * deviceToken, keyVersion}` to the joiner's exchange key and sends only that
 * sealed box plus `SHA-256(deviceToken)`.
 */
export async function approveJoin(
  deps: ApproveJoinDeps,
  input: ApproveJoinInput,
): Promise<AppResult<ApproveJoinOutput>> {
  const owner = requireOwner(input.credentials);
  if (owner.error) return fail(owner.error);
  const role = DeviceRoleSchema.safeParse(input.assignedRole);
  if (!role.success) return invalid("Unknown role");

  const view = await getPendingJoin(deps, input);
  if (view.error) return fail(view.error);
  const { status, pendingDevice, sasMatches } = view.data;
  if (pendingDevice === null || status !== "pending") {
    return fail(createMeshError("PAIRING_CLOSED", "No device is waiting for approval."));
  }
  if (!sasMatches) {
    return fail(
      createMeshError(
        "INVALID_SIGNATURE",
        "The verification digits do not match; the join request may have been tampered with.",
      ),
    );
  }

  const auth = await authOf(input.credentials);
  const workspace = await deps.workspaces.getWorkspace(auth);
  if (workspace.error) return fail(workspace.error);

  const deviceToken = generateDeviceToken();
  const issuedTokenHash = await hashToken(deviceToken);
  const bundle: z.infer<typeof ApprovalBundleSchema> = {
    v: 1,
    workspaceKey: input.credentials.workspaceKey,
    deviceToken,
    keyVersion: workspace.data.keyVersion,
  };
  const box = await sealPayload(
    pendingDevice.exchangePublicKey,
    JSON.stringify(bundle),
    input.sessionId,
  );

  const approved = await deps.pairing.approve(auth, {
    sessionId: input.sessionId,
    assignedRole: role.data,
    encryptedWorkspaceKey: serializeSealedBox(box),
    issuedTokenHash,
  });
  if (approved.error) return fail(approved.error);

  return ok({
    sessionId: input.sessionId,
    assignedRole: role.data,
    deviceName: pendingDevice.name,
  });
}

export interface RejectJoinDeps {
  readonly pairing: IPairingPort;
}

export interface RejectJoinInput {
  readonly credentials: LocalCredentials;
  readonly sessionId: string;
}

/** Owner-only. Cancels the session; the joiner's {@link claimApproval} fails. */
export async function rejectJoin(
  deps: RejectJoinDeps,
  input: RejectJoinInput,
): Promise<AppResult<null>> {
  const owner = requireOwner(input.credentials);
  if (owner.error) return fail(owner.error);
  const cancelled = await deps.pairing.cancel(await authOf(input.credentials), input.sessionId);
  return cancelled.error ? fail(cancelled.error) : ok(null);
}

// ---------------------------------------------------------------------------
// Joining side: claimApproval
// ---------------------------------------------------------------------------

export interface ClaimApprovalDeps {
  readonly workspaces: IWorkspaceStore;
  readonly pairing: IPairingPort;
  readonly credentials: ICredentialStore;
  /** Injectable for tests; defaults to `setTimeout`. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface ClaimApprovalInput {
  readonly join: PendingJoin;
  /** Polling interval. Default 1000 ms. */
  readonly intervalMs?: number;
  /** Give up after this long (`PAIRING_EXPIRED`). Default 5 minutes. */
  readonly timeoutMs?: number;
}

export interface ClaimApprovalOutput {
  readonly workspaceId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly role: DeviceRole;
  readonly keyVersion: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits for the owner's decision, opens the sealed bundle with the local
 * exchange key, checks the new token works, stores credentials, then acks so
 * the server can purge the sealed secrets.
 */
export async function claimApproval(
  deps: ClaimApprovalDeps,
  input: ClaimApprovalInput,
): Promise<AppResult<ClaimApprovalOutput>> {
  const { join } = input;
  const sleep = deps.sleep ?? defaultSleep;
  const intervalMs = input.intervalMs ?? 1000;
  const maxPolls = Math.max(1, Math.ceil((input.timeoutMs ?? 5 * 60_000) / intervalMs));

  let approved: Awaited<ReturnType<IPairingPort["getSession"]>>["data"] = null;
  for (let poll = 0; poll < maxPolls && approved === null; poll += 1) {
    const view = await deps.pairing.getSession(join.sessionId, join.codeHash);
    if (view.error) return fail(view.error);
    switch (view.data.status) {
      case "approved":
        approved = view.data;
        break;
      case "cancelled":
        return fail(createMeshError("PAIRING_CLOSED", "The pairing request was rejected."));
      case "expired":
        return fail(createMeshError("PAIRING_EXPIRED"));
      case "open":
      case "pending":
        await sleep(intervalMs);
        break;
    }
  }
  if (approved === null) return fail(createMeshError("PAIRING_EXPIRED"));

  const { encryptedWorkspaceKey, workspaceId, deviceId, assignedRole } = approved;
  if (!encryptedWorkspaceKey || !workspaceId || !deviceId || !assignedRole) {
    return fail(createMeshError("DECRYPT_FAILED", "The approval is missing required fields."));
  }
  const box = parseSealedBox(encryptedWorkspaceKey);
  if (box === null) return fail(createMeshError("DECRYPT_FAILED", "Malformed sealed bundle."));
  const opened = await openPayload(join.exchange.privateKey, box, join.sessionId);
  if (opened.error) return fail(opened.error);
  const bundle = parseBundle(opened.data);
  if (bundle === null) {
    return fail(createMeshError("DECRYPT_FAILED", "The sealed bundle has an unexpected shape."));
  }

  // Prove the issued token is live before persisting anything.
  const auth = { workspaceId, tokenHash: await hashToken(bundle.deviceToken) };
  const workspace = await deps.workspaces.getWorkspace(auth);
  if (workspace.error) return fail(workspace.error);

  const credentials = LocalCredentialsSchema.safeParse({
    convexUrl: join.convexUrl,
    workspaceId,
    deviceId,
    role: assignedRole,
    deviceName: join.device.name,
    deviceToken: bundle.deviceToken,
    signPublicKey: join.signing.publicKey,
    signPrivateKey: join.signing.privateKey,
    exchangePrivateKey: join.exchange.privateKey,
    workspaceKey: bundle.workspaceKey,
    keyVersion: bundle.keyVersion,
  });
  if (!credentials.success) return invalid(`Invalid credentials: ${credentials.error.message}`);

  const saved = await deps.credentials.save(credentials.data);
  if (saved.error) return fail(saved.error);

  const acked = await deps.pairing.ackClaim(join.sessionId, join.codeHash);
  if (acked.error) return fail(acked.error);

  return ok({
    workspaceId,
    deviceId,
    deviceName: credentials.data.deviceName,
    role: credentials.data.role,
    keyVersion: credentials.data.keyVersion,
  });
}

function parseBundle(bytes: Uint8Array): z.infer<typeof ApprovalBundleSchema> | null {
  try {
    const parsed = ApprovalBundleSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
