import {
  base64urlDecode,
  base64urlEncode,
  canonicalJson,
  signCanonical,
  verifyCanonical,
} from "@dev-mesh/crypto";
import { z } from "zod";
import type { ActionSignerKey, NonceCache } from "../useCases/actionAuth";
import {
  verifyAttachTicket,
  type AttachPurpose,
  type AttachTicketBody,
  type AttachTicketRejection,
  type ExpectedAttach,
} from "./attachTicket";
import { createSecureChannel, type SecureChannel } from "./ptyFrames";
import { RELAY_MESSAGE_KIND } from "./relayWire";

/**
 * Mutual authentication and session keys between a browser (initiator) and a
 * runner (responder), end to end through a relay that sees none of it.
 *
 *   I -> R  hello      {roomId, eph_i, nonce_i}                          (plain)
 *   R -> I  challenge  {eph_r, nonce_r, enc_hs{runnerSign, sig_r}}
 *   I -> R  auth       enc_hs{deviceId, initiatorSign, ticket, sig_i}
 *   R -> I  confirm    first data frame (seq 0, ping) sealed with the new keys
 *
 * - th1 = H(roomId, both ephemeral keys, both nonces); hs key = HKDF(X25519, th1).
 * - sig_r signs th1 + the runner key: only the real runner can vouch for eph_r,
 *   so a relay that swaps keys cannot complete the exchange. The initiator checks
 *   the runner key against the one it pinned from the control plane.
 * - sig_i signs th2 (th1 + runner key) + its device id and key + the ticket hash.
 *   The runner accepts only a pinned, active owner key, and a ticket that the same
 *   device signed, so a relay that swaps eph_i fails on the transcript.
 * - th3 binds both identities and the ticket; the two directional AES-256-GCM
 *   keys are HKDF(X25519, th3, info = "<role label>"): one key per direction.
 * - Identities and the ticket travel encrypted under the hs key, so a passive
 *   relay sees only ephemeral keys, nonces and lengths.
 *
 * The ticket's nonce is consumed only after every other check passes.
 */

const HS_DOMAIN = "dev-mesh/relay-hs/v1";
const TH_RESPONDER_SIG = `${HS_DOMAIN}/responder`;
const TH_INITIATOR_SIG = `${HS_DOMAIN}/initiator`;
const KEY_INFO_I2R = "dev-mesh/relay/v1 key initiator->responder";
const KEY_INFO_R2I = "dev-mesh/relay/v1 key responder->initiator";
const MAX_HANDSHAKE_PAYLOAD_BYTES = 8 * 1024;
const B64 = z.string().regex(/^[A-Za-z0-9_-]+$/);

const HelloSchema = z
  .object({
    v: z.literal(1),
    roomId: z.string().min(22).max(128),
    eph: B64.max(64),
    nonce: B64.max(64),
  })
  .strict();
const ChallengeSchema = z
  .object({
    v: z.literal(1),
    eph: B64.max(64),
    nonce: B64.max(64),
    iv: B64.max(32),
    ct: B64.max(2048),
  })
  .strict();
const AuthSchema = z.object({ v: z.literal(1), iv: B64.max(32), ct: B64.max(6144) }).strict();
const ChallengeBodySchema = z.object({ sign: B64.max(64), sig: B64.max(128) }).strict();
const AuthBodySchema = z
  .object({
    deviceId: z.string().min(1).max(256),
    sign: B64.max(64),
    ticket: z.string().min(1).max(4096),
    sig: B64.max(128),
  })
  .strict();

const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// Room id
// ---------------------------------------------------------------------------

/**
 * Opaque room id for the relay: `base64url(HMAC-SHA256(workspaceKey, domain || {purpose, targetDeviceId, name}))`.
 * Only holders of the workspace key can compute or link it; the relay sees 43
 * random-looking characters and no device or session name. `name` is the tmux
 * session name (or preview id when `purpose` is `preview`).
 */
export async function deriveRoomId(
  workspaceKey: string,
  targetDeviceId: string,
  name: string,
  purpose: AttachPurpose = "pty",
): Promise<string> {
  const raw = base64urlDecode(workspaceKey);
  if (raw.length !== 32) throw new RangeError("Workspace key must be 32 bytes");
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    raw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const message = encoder.encode(
    `dev-mesh/relay-room/v1\n${canonicalJson({ purpose, targetDeviceId, name })}`,
  );
  return base64urlEncode(new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", key, message)));
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

async function sha256(label: string, value: unknown): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(
    await globalThis.crypto.subtle.digest(
      "SHA-256",
      encoder.encode(`${label}\n${canonicalJson(value)}`),
    ),
  );
}

function randomB64(bytes: number): string {
  const out = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(out);
  return base64urlEncode(out);
}

function decodeKey(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bytes = base64urlDecode(value);
    return bytes.length === 32 && base64urlEncode(bytes) === value ? bytes : null;
  } catch {
    return null;
  }
}

async function generateEphemeral(): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const pair = (await globalThis.crypto.subtle.generateKey("X25519", true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const raw = new Uint8Array(await globalThis.crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: base64urlEncode(raw) };
}

/** X25519 shared secret; `null` for a malformed or low-order peer key. */
async function sharedSecret(
  privateKey: CryptoKey,
  peerPublic: string,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const raw = decodeKey(peerPublic);
  if (raw === null) return null;
  try {
    const peer = await globalThis.crypto.subtle.importKey("raw", raw, "X25519", false, []);
    const bits = new Uint8Array(
      await globalThis.crypto.subtle.deriveBits({ name: "X25519", public: peer }, privateKey, 256),
    );
    return bits.some((byte) => byte !== 0) ? bits : null;
  } catch {
    return null;
  }
}

async function hkdfKey(
  shared: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  info: string,
): Promise<CryptoKey> {
  const base = await globalThis.crypto.subtle.importKey("raw", shared, "HKDF", false, [
    "deriveKey",
  ]);
  return globalThis.crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(info) },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function aad(label: string, hash: Uint8Array): Uint8Array<ArrayBuffer> {
  const prefix = encoder.encode(`${HS_DOMAIN} ${label}\0`);
  const out = new Uint8Array(prefix.length + hash.length);
  out.set(prefix, 0);
  out.set(hash, prefix.length);
  return out;
}

async function sealJson(
  key: CryptoKey,
  additionalData: Uint8Array<ArrayBuffer>,
  value: unknown,
): Promise<{ iv: string; ct: string }> {
  const iv = new Uint8Array(12);
  globalThis.crypto.getRandomValues(iv);
  const ct = new Uint8Array(
    await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData, tagLength: 128 },
      key,
      encoder.encode(JSON.stringify(value)),
    ),
  );
  return { iv: base64urlEncode(iv), ct: base64urlEncode(ct) };
}

async function openJson(
  key: CryptoKey,
  additionalData: Uint8Array<ArrayBuffer>,
  message: { iv: string; ct: string },
): Promise<unknown | null> {
  try {
    const iv = base64urlDecode(message.iv);
    if (iv.length !== 12) return null;
    const plain = await globalThis.crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData, tagLength: 128 },
      key,
      base64urlDecode(message.ct),
    );
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain));
  } catch {
    return null;
  }
}

function encodeMessage(kind: number, body: unknown): Uint8Array {
  const json = encoder.encode(JSON.stringify(body));
  const out = new Uint8Array(1 + json.length);
  out[0] = kind;
  out.set(json, 1);
  return out;
}

function decodeMessage<T>(payload: Uint8Array, kind: number, schema: z.ZodType<T>): T | null {
  if (payload.length < 2 || payload.length > MAX_HANDSHAKE_PAYLOAD_BYTES || payload[0] !== kind) {
    return null;
  }
  try {
    const parsed = schema.safeParse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(1))),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function sessionChannel(input: {
  roomId: string;
  role: "initiator" | "responder";
  shared: Uint8Array<ArrayBuffer>;
  th3: Uint8Array<ArrayBuffer>;
}): Promise<SecureChannel> {
  const [i2r, r2i] = await Promise.all([
    hkdfKey(input.shared, input.th3, KEY_INFO_I2R),
    hkdfKey(input.shared, input.th3, KEY_INFO_R2I),
  ]);
  return createSecureChannel({
    roomId: input.roomId,
    role: input.role,
    sendKey: input.role === "initiator" ? i2r : r2i,
    receiveKey: input.role === "initiator" ? r2i : i2r,
  });
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type HandshakeFailure =
  | "BAD_MESSAGE"
  | "UNEXPECTED_MESSAGE"
  | "ROOM_MISMATCH"
  | "BAD_KEY"
  | "DECRYPT_FAILED"
  | "RUNNER_KEY_MISMATCH"
  | "BAD_RUNNER_SIGNATURE"
  | "INITIATOR_NOT_OWNER"
  | "BAD_INITIATOR_SIGNATURE"
  | "TICKET_REJECTED"
  | "TICKET_ISSUER_MISMATCH"
  | "BAD_CONFIRMATION";

export interface HandshakePeer {
  readonly signPublicKey: string;
  /** Set on the responder side: who attached and what the ticket allows. */
  readonly deviceId?: string;
  readonly ticket?: AttachTicketBody;
}

export type HandshakeStep =
  | {
      readonly ok: true;
      /** Envelope payload to send to the peer, or `null` when there is nothing to send. */
      readonly reply: Uint8Array | null;
      /** Set once, when the session is established; keep it and drop the handshake object. */
      readonly channel: SecureChannel | null;
      readonly peer: HandshakePeer | null;
    }
  | {
      readonly ok: false;
      readonly reason: HandshakeFailure;
      readonly ticketReason?: AttachTicketRejection;
    };

export type HandshakeState =
  | "new"
  | "awaiting-challenge"
  | "awaiting-confirm"
  | "awaiting-hello"
  | "awaiting-auth"
  | "established"
  | "failed";

const fail = (reason: HandshakeFailure, ticketReason?: AttachTicketRejection): HandshakeStep =>
  ticketReason === undefined ? { ok: false, reason } : { ok: false, reason, ticketReason };

// ---------------------------------------------------------------------------
// Initiator (browser)
// ---------------------------------------------------------------------------

export interface InitiatorHandshakeInput {
  readonly roomId: string;
  readonly identity: {
    readonly deviceId: string;
    /** base64url PKCS#8 Ed25519 private key. */
    readonly signPrivateKey: string;
    /** base64url raw Ed25519 public key, as pinned in the workspace. */
    readonly signPublicKey: string;
  };
  /** The runner's Ed25519 key as the control plane lists it for the target device. */
  readonly expectedRunnerSignPublicKey: string;
  /** Ticket this device signed with `createAttachTicket` for this room. */
  readonly ticket: string;
}

export interface InitiatorHandshake {
  readonly state: HandshakeState;
  /** Envelope payload for the `hello`; call once, when the relay reports the runner. */
  start(): Promise<Uint8Array>;
  /** Feed every envelope payload the runner sends until a step returns the channel. */
  receive(payload: Uint8Array): Promise<HandshakeStep>;
}

export function createInitiatorHandshake(input: InitiatorHandshakeInput): InitiatorHandshake {
  let state: HandshakeState = "new";
  let ephemeral: Awaited<ReturnType<typeof generateEphemeral>> | null = null;
  let nonceI = "";
  let pending: { channel: SecureChannel; th3: Uint8Array<ArrayBuffer> } | null = null;

  const failed = (
    reason: HandshakeFailure,
    ticketReason?: AttachTicketRejection,
  ): HandshakeStep => {
    state = "failed";
    return fail(reason, ticketReason);
  };

  async function onChallenge(payload: Uint8Array): Promise<HandshakeStep> {
    const message = decodeMessage(payload, RELAY_MESSAGE_KIND.challenge, ChallengeSchema);
    if (message === null || ephemeral === null) return failed("BAD_MESSAGE");
    const shared = await sharedSecret(ephemeral.privateKey, message.eph);
    if (shared === null) return failed("BAD_KEY");
    const th1 = await sha256(`${HS_DOMAIN}/th1`, {
      roomId: input.roomId,
      i: { eph: ephemeral.publicKey, nonce: nonceI },
      r: { eph: message.eph, nonce: message.nonce },
    });
    const hsKey = await hkdfKey(shared, th1, `${HS_DOMAIN} handshake`);
    const opened = await openJson(hsKey, aad("challenge", th1), message);
    const body = ChallengeBodySchema.safeParse(opened);
    if (!body.success) return failed("DECRYPT_FAILED");
    if (body.data.sign !== input.expectedRunnerSignPublicKey) return failed("RUNNER_KEY_MISMATCH");
    const signedByRunner = await verifyCanonical(
      body.data.sign,
      { domain: TH_RESPONDER_SIG, th1: base64urlEncode(th1), sign: body.data.sign },
      body.data.sig,
    );
    if (!signedByRunner) return failed("BAD_RUNNER_SIGNATURE");

    const th2 = await sha256(`${HS_DOMAIN}/th2`, {
      th1: base64urlEncode(th1),
      responder: { sign: body.data.sign },
    });
    const ticketSha = base64urlEncode(await sha256(`${HS_DOMAIN}/ticket`, input.ticket));
    const initiator = { deviceId: input.identity.deviceId, sign: input.identity.signPublicKey };
    const sig = await signCanonical(input.identity.signPrivateKey, {
      domain: TH_INITIATOR_SIG,
      th2: base64urlEncode(th2),
      initiator,
      ticketSha,
    });
    const th3 = await sha256(`${HS_DOMAIN}/th3`, {
      th2: base64urlEncode(th2),
      initiator,
      ticketSha,
    });
    const sealed = await sealJson(hsKey, aad("auth", th2), {
      deviceId: initiator.deviceId,
      sign: initiator.sign,
      ticket: input.ticket,
      sig,
    });
    pending = {
      channel: await sessionChannel({ roomId: input.roomId, role: "initiator", shared, th3 }),
      th3,
    };
    state = "awaiting-confirm";
    return {
      ok: true,
      reply: encodeMessage(RELAY_MESSAGE_KIND.auth, { v: 1, ...sealed }),
      channel: null,
      peer: null,
    };
  }

  async function onConfirm(payload: Uint8Array): Promise<HandshakeStep> {
    if (pending === null) return failed("UNEXPECTED_MESSAGE");
    const opened = await pending.channel.open(payload);
    if (
      !opened.ok ||
      opened.frame.seq !== 0 ||
      opened.frame.type !== "ping" ||
      opened.frame.streamId !== 0 ||
      !sameBytes(opened.frame.payload, pending.th3)
    ) {
      return failed("BAD_CONFIRMATION");
    }
    state = "established";
    return {
      ok: true,
      reply: null,
      channel: pending.channel,
      peer: { signPublicKey: input.expectedRunnerSignPublicKey },
    };
  }

  return {
    get state() {
      return state;
    },
    async start() {
      if (state !== "new") throw new Error("Handshake already started");
      ephemeral = await generateEphemeral();
      nonceI = randomB64(16);
      state = "awaiting-challenge";
      return encodeMessage(RELAY_MESSAGE_KIND.hello, {
        v: 1,
        roomId: input.roomId,
        eph: ephemeral.publicKey,
        nonce: nonceI,
      });
    },
    async receive(payload) {
      try {
        if (state === "awaiting-challenge") return await onChallenge(payload);
        if (state === "awaiting-confirm") return await onConfirm(payload);
      } catch {
        return failed("BAD_MESSAGE");
      }
      return failed("UNEXPECTED_MESSAGE");
    },
  };
}

// ---------------------------------------------------------------------------
// Responder (runner)
// ---------------------------------------------------------------------------

export interface ResponderHandshakeInput {
  readonly roomId: string;
  readonly identity: {
    /** base64url PKCS#8 Ed25519 private key of the runner. */
    readonly signPrivateKey: string;
    readonly signPublicKey: string;
  };
  /** The runner's pinned owner keys; the browser must be one of them. */
  readonly ownerPublicKeys: readonly ActionSignerKey[];
  /** What this room may attach: workspace, this runner's id, purpose, session or preview. */
  readonly expected: ExpectedAttach;
  /** Shared across handshakes so a ticket cannot be used twice. */
  readonly seenNonces: NonceCache;
  readonly nowMs: () => number;
}

export interface ResponderHandshake {
  readonly state: HandshakeState;
  /** Feed every envelope payload the browser sends until a step returns the channel. */
  receive(payload: Uint8Array): Promise<HandshakeStep>;
}

export function createResponderHandshake(input: ResponderHandshakeInput): ResponderHandshake {
  let state: HandshakeState = "awaiting-hello";
  let context: {
    shared: Uint8Array<ArrayBuffer>;
    hsKey: CryptoKey;
    th2: Uint8Array<ArrayBuffer>;
  } | null = null;

  const failed = (
    reason: HandshakeFailure,
    ticketReason?: AttachTicketRejection,
  ): HandshakeStep => {
    state = "failed";
    return fail(reason, ticketReason);
  };

  async function onHello(payload: Uint8Array): Promise<HandshakeStep> {
    const hello = decodeMessage(payload, RELAY_MESSAGE_KIND.hello, HelloSchema);
    if (hello === null) return failed("BAD_MESSAGE");
    if (hello.roomId !== input.roomId) return failed("ROOM_MISMATCH");
    const ephemeral = await generateEphemeral();
    const shared = await sharedSecret(ephemeral.privateKey, hello.eph);
    if (shared === null) return failed("BAD_KEY");
    const nonceR = randomB64(16);
    const th1 = await sha256(`${HS_DOMAIN}/th1`, {
      roomId: input.roomId,
      i: { eph: hello.eph, nonce: hello.nonce },
      r: { eph: ephemeral.publicKey, nonce: nonceR },
    });
    const hsKey = await hkdfKey(shared, th1, `${HS_DOMAIN} handshake`);
    const sig = await signCanonical(input.identity.signPrivateKey, {
      domain: TH_RESPONDER_SIG,
      th1: base64urlEncode(th1),
      sign: input.identity.signPublicKey,
    });
    const sealed = await sealJson(hsKey, aad("challenge", th1), {
      sign: input.identity.signPublicKey,
      sig,
    });
    const th2 = await sha256(`${HS_DOMAIN}/th2`, {
      th1: base64urlEncode(th1),
      responder: { sign: input.identity.signPublicKey },
    });
    context = { shared, hsKey, th2 };
    state = "awaiting-auth";
    return {
      ok: true,
      reply: encodeMessage(RELAY_MESSAGE_KIND.challenge, {
        v: 1,
        eph: ephemeral.publicKey,
        nonce: nonceR,
        ...sealed,
      }),
      channel: null,
      peer: null,
    };
  }

  async function onAuth(payload: Uint8Array): Promise<HandshakeStep> {
    const message = decodeMessage(payload, RELAY_MESSAGE_KIND.auth, AuthSchema);
    if (message === null || context === null) return failed("BAD_MESSAGE");
    const { shared, hsKey, th2 } = context;
    const body = AuthBodySchema.safeParse(await openJson(hsKey, aad("auth", th2), message));
    if (!body.success) return failed("DECRYPT_FAILED");
    const { deviceId, sign, ticket, sig } = body.data;

    const owner = input.ownerPublicKeys.find(
      (key) =>
        key.deviceId === deviceId &&
        key.role === "owner" &&
        key.revokedAt === undefined &&
        key.signPublicKey === sign,
    );
    if (owner === undefined) return failed("INITIATOR_NOT_OWNER");
    const ticketSha = base64urlEncode(await sha256(`${HS_DOMAIN}/ticket`, ticket));
    const initiator = { deviceId, sign };
    const signed = await verifyCanonical(
      sign,
      { domain: TH_INITIATOR_SIG, th2: base64urlEncode(th2), initiator, ticketSha },
      sig,
    );
    if (!signed) return failed("BAD_INITIATOR_SIGNATURE");

    const verdict = await verifyAttachTicket({
      ticket,
      ownerPublicKeys: input.ownerPublicKeys,
      expected: input.expected,
      seenNonces: input.seenNonces,
      nowMs: input.nowMs(),
    });
    if (!verdict.ok) return failed("TICKET_REJECTED", verdict.reason);
    if (verdict.ticket.issuerDeviceId !== deviceId) return failed("TICKET_ISSUER_MISMATCH");

    const th3 = await sha256(`${HS_DOMAIN}/th3`, {
      th2: base64urlEncode(th2),
      initiator,
      ticketSha,
    });
    const channel = await sessionChannel({ roomId: input.roomId, role: "responder", shared, th3 });
    const confirm = await channel.seal({
      channel: "pty",
      streamId: 0,
      type: "ping",
      payload: th3,
    });
    state = "established";
    context = null;
    return {
      ok: true,
      reply: confirm,
      channel,
      peer: { signPublicKey: sign, deviceId, ticket: verdict.ticket },
    };
  }

  return {
    get state() {
      return state;
    },
    async receive(payload) {
      try {
        if (state === "awaiting-hello") return await onHello(payload);
        if (state === "awaiting-auth") return await onAuth(payload);
      } catch {
        return failed("BAD_MESSAGE");
      }
      return failed("UNEXPECTED_MESSAGE");
    },
  };
}
