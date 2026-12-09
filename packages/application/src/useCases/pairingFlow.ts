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
  ITrustStore,
  IWorkspaceStore,
  PairingOwnerIdentity,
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
  requireOwner,
  type AppResult,
  type DeviceProfile,
} from "./shared";
import { parseEnvelope, serializeEnvelope, signEnvelope, verifyEnvelope } from "./signedEnvelope";

/** Content of the box inside the signed envelope carried in `encryptedWorkspaceKey` on approval. */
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
    if (parsed.success) return ok({ code: parsed.data.code, convexUrl: parsed.data.convexUrl });
    const url = PairingInvitePayloadSchema.shape.convexUrl.safeParse(params.get("u"));
    return invalid(
      url.success
        ? "Invalid or unsupported invite link"
        : "Invalid invite link: the Convex URL must use https (http is allowed only for localhost)",
    );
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
// SAS
// ---------------------------------------------------------------------------

/**
 * Both sides call this with the same inputs: the pairing code, the owner's
 * name and signing key, and the joiner's whole record. Malformed keys (which
 * only a misbehaving control plane can produce) become a clean error.
 */
async function computeSas(
  code: string,
  owner: { readonly name: string; readonly signPublicKey: string },
  joiner: PendingDevice,
): Promise<AppResult<string>> {
  try {
    return ok(await deriveSasCode({ code, owner, joiner }));
  } catch (cause) {
    return fail(
      createMeshError(
        "INVALID_SIGNATURE",
        `The pairing data is malformed and cannot be verified: ${cause instanceof Error ? cause.message : "unknown error"}`,
      ),
    );
  }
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
  /**
   * The owner device as the control plane reported it. Not trusted until the
   * humans compare `sas`, which covers its name and signing key.
   */
  readonly owner: PairingOwnerIdentity;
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

  const profile = parseDeviceProfile(input.device, {
    signPublicKey: signing.publicKey,
    exchangePublicKey: exchange.publicKey,
  });
  if (profile.error) return fail(profile.error);
  const pending = PendingDeviceSchema.safeParse(profile.data);
  if (!pending.success) return invalid(`Invalid pending device: ${pending.error.message}`);

  const submitted = await deps.pairing.submitRequest({ codeHash, device: pending.data });
  if (submitted.error) return fail(submitted.error);

  // The SAS needs the owner's key, which only the control plane's reply carries.
  // A forged owner key yields digits that differ from the owner's screen.
  const { owner } = submitted.data;
  const sas = await computeSas(invite.data.code, owner, pending.data);
  if (sas.error) return fail(sas.error);

  return ok({
    convexUrl: url.data,
    code: invite.data.code,
    codeHash,
    sessionId: submitted.data.sessionId,
    owner,
    sas: sas.data,
    device: pending.data,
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
   * SAS computed locally by the owner from its own copy of the code, its own
   * identity and the pending record as stored right now. Show this to the
   * human and pass it back to {@link approveJoin}.
   */
  readonly sas: string | null;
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
    return ok({ status, pendingDevice: null, sas: null });
  }
  const sas = await computeSas(
    code,
    { name: input.credentials.deviceName, signPublicKey: input.credentials.signPublicKey },
    pendingDevice,
  );
  if (sas.error) return fail(sas.error);
  return ok({ status, pendingDevice, sas: sas.data });
}

export interface ApproveJoinDeps {
  readonly workspaces: IWorkspaceStore;
  readonly pairing: IPairingPort;
  /** Receives the approved device's keys as a human-verified pin. */
  readonly trust: ITrustStore;
}

export interface ApproveJoinInput {
  readonly credentials: LocalCredentials;
  readonly sessionId: string;
  readonly code: string;
  readonly assignedRole: DeviceRole;
  /**
   * The digits the human saw and confirmed (from {@link getPendingJoin}). The
   * pending record is fetched again and must still produce exactly these
   * digits, so what is approved is what was verified.
   */
  readonly confirmedSas: string;
}

export interface ApproveJoinOutput {
  readonly sessionId: string;
  readonly assignedRole: DeviceRole;
  readonly deviceName: string;
  readonly deviceId: string;
}

/**
 * Owner-only. Call after the human compared the SAS. Re-fetches the pending
 * record and refuses unless it still yields `confirmedSas`, issues a fresh
 * `deviceToken`, seals `{workspaceKey, deviceToken, keyVersion}` to the
 * joiner's exchange key, signs the sealed box with this device's signing key
 * and sends only that envelope plus `SHA-256(deviceToken)`. Afterwards it
 * checks the device row the control plane created carries the verified keys,
 * and pins them locally.
 */
export async function approveJoin(
  deps: ApproveJoinDeps,
  input: ApproveJoinInput,
): Promise<AppResult<ApproveJoinOutput>> {
  const owner = requireOwner(input.credentials);
  if (owner.error) return fail(owner.error);
  const role = DeviceRoleSchema.safeParse(input.assignedRole);
  if (!role.success) return invalid("Unknown role");
  if (!/^\d{4}$/.test(input.confirmedSas))
    return invalid("confirmedSas must be the 4 digits shown");

  const view = await getPendingJoin(deps, input);
  if (view.error) return fail(view.error);
  const { status, pendingDevice, sas } = view.data;
  if (pendingDevice === null || status !== "pending") {
    return fail(createMeshError("PAIRING_CLOSED", "No device is waiting for approval."));
  }
  if (sas !== input.confirmedSas) {
    return fail(
      createMeshError(
        "INVALID_SIGNATURE",
        "The join request changed after the verification digits were shown; it may have been tampered with.",
      ),
    );
  }

  const { credentials } = input;
  if (!credentials.exchangePrivateKey) {
    return invalid("This device has no exchange key; it cannot approve devices.");
  }
  const auth = await authOf(credentials);
  const workspace = await deps.workspaces.getWorkspace(auth);
  if (workspace.error) return fail(workspace.error);
  if (workspace.data.keyVersion !== credentials.keyVersion) {
    return invalid(
      `This device holds workspace key version ${String(credentials.keyVersion)} but the workspace is at ` +
        `${String(workspace.data.keyVersion)}. Run \`dev-mesh sync-key\` first, then approve again.`,
    );
  }

  const deviceToken = generateDeviceToken();
  const issuedTokenHash = await hashToken(deviceToken);
  const bundle: z.infer<typeof ApprovalBundleSchema> = {
    v: 1,
    workspaceKey: credentials.workspaceKey,
    deviceToken,
    keyVersion: credentials.keyVersion,
  };
  const box = await sealPayload(
    pendingDevice.exchangePublicKey,
    JSON.stringify(bundle),
    input.sessionId,
  );
  const envelope = await signEnvelope(credentials.signPrivateKey, {
    purpose: "pairing-approval",
    context: input.sessionId,
    keyVersion: credentials.keyVersion,
    signerDeviceId: credentials.deviceId,
    recipientExchangePublicKey: pendingDevice.exchangePublicKey,
    box,
  });

  const approved = await deps.pairing.approve(auth, {
    sessionId: input.sessionId,
    assignedRole: role.data,
    encryptedWorkspaceKey: serializeEnvelope(envelope),
    issuedTokenHash,
  });
  if (approved.error) return fail(approved.error);
  const { deviceId } = approved.data;

  // The control plane copied the pending record into a device row when it
  // approved. If that row does not carry the keys the human verified, the
  // record was swapped after it was read: cut the device off.
  const listed = await deps.workspaces.listDevices(auth);
  const created = listed.error === null ? listed.data.find((d) => d.id === deviceId) : undefined;
  if (
    created === undefined ||
    created.signPublicKey !== pendingDevice.signPublicKey ||
    created.exchangePublicKey !== pendingDevice.exchangePublicKey
  ) {
    await deps.workspaces.revokeDevice(auth, deviceId);
    return fail(
      createMeshError(
        "INVALID_SIGNATURE",
        "The device created by the control plane does not carry the verified keys; it was revoked.",
      ),
    );
  }

  await deps.trust.pin({
    deviceId,
    name: pendingDevice.name,
    role: role.data,
    signPublicKey: pendingDevice.signPublicKey,
    exchangePublicKey: pendingDevice.exchangePublicKey,
  });

  return ok({
    sessionId: input.sessionId,
    assignedRole: role.data,
    deviceName: pendingDevice.name,
    deviceId,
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
  /** Receives the owner's signing key as a pin once its signature is verified. */
  readonly trust: ITrustStore;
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

/** Attempts at confirming the claim before giving up; the owner's device is revoked if none lands. */
const ACK_ATTEMPTS = 3;

/**
 * Waits for the owner's decision, verifies the owner's signature on the
 * envelope against the key the humans compared in the SAS, opens the sealed
 * bundle with the local exchange key, checks the new token works, pins the
 * owner, stores credentials, then acks so the server can purge the sealed
 * secrets.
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
  const envelope = parseEnvelope(encryptedWorkspaceKey);
  if (envelope === null) return fail(createMeshError("DECRYPT_FAILED", "Malformed sealed bundle."));
  if (
    envelope.purpose !== "pairing-approval" ||
    envelope.context !== join.sessionId ||
    envelope.signerDeviceId !== join.owner.deviceId ||
    envelope.recipientExchangePublicKey !== join.exchange.publicKey
  ) {
    return fail(
      createMeshError(
        "INVALID_SIGNATURE",
        "The approval is not addressed to this pairing request or was issued by a different device.",
      ),
    );
  }
  // The owner key was covered by the SAS the humans compared, so a signature
  // that verifies against it proves the bundle comes from the device the owner
  // approved on, not from the control plane.
  if (!(await verifyEnvelope(envelope, join.owner.signPublicKey))) {
    return fail(
      createMeshError("INVALID_SIGNATURE", "The approval is not signed by the owner device."),
    );
  }
  const opened = await openPayload(join.exchange.privateKey, envelope.box, join.sessionId);
  if (opened.error) return fail(opened.error);
  const bundle = parseBundle(opened.data);
  if (bundle === null) {
    return fail(createMeshError("DECRYPT_FAILED", "The sealed bundle has an unexpected shape."));
  }
  if (bundle.keyVersion !== envelope.keyVersion) {
    return fail(
      createMeshError("INVALID_SIGNATURE", "The signed key version does not match the bundle."),
    );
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

  await deps.trust.pin({
    deviceId: join.owner.deviceId,
    name: join.owner.name,
    role: "owner",
    signPublicKey: join.owner.signPublicKey,
  });

  const saved = await deps.credentials.save(credentials.data);
  if (saved.error) return fail(saved.error);

  let acked = await deps.pairing.ackClaim(join.sessionId, join.codeHash);
  for (let attempt = 1; acked.error !== null && attempt < ACK_ATTEMPTS; attempt += 1) {
    await sleep(intervalMs);
    acked = await deps.pairing.ackClaim(join.sessionId, join.codeHash);
  }
  if (acked.error) {
    // Credentials stay on disk: they are valid. Without the ack the control
    // plane revokes the new device about a minute after approval.
    return fail({
      ...acked.error,
      message:
        `This device's credentials were saved, but confirming the pairing failed: ${acked.error.message} ` +
        "Unconfirmed devices are revoked by the control plane shortly after approval; " +
        "if 'dev-mesh devices' reports this device as revoked, ask the owner to pair it again.",
    });
  }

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
