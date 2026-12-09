import {
  ATTACH_TICKET_DEFAULT_TTL_MS,
  ATTACH_TICKET_MAX_TTL_MS,
  createAttachTicket,
  deriveRoomId,
  type AppResult,
} from "@dev-mesh/application";
import { can } from "../roles/gating";
import type { WebCredentials } from "../web-keystore/credentials";

const refuse = <T>(code: "UNAUTHORIZED" | "INVALID_INPUT", message: string): AppResult<T> =>
  ({ data: null, error: { code, message } }) as AppResult<T>;

export interface MintPtyTicketInput {
  readonly targetDeviceId: string;
  readonly sessionName: string;
  readonly nowMs: number;
  /** Defaults to 30 s; must be in (0, 60 s]. */
  readonly ttlMs?: number | undefined;
}

/**
 * Signs a `pty` attach ticket for one tmux session of one host with this
 * browser's owner signing key. A guest or runner holds no such key and gets
 * `UNAUTHORIZED`; a ttl beyond 60 s is refused before anything is signed.
 */
export async function mintPtyTicket(
  credentials: WebCredentials,
  input: MintPtyTicketInput,
): Promise<AppResult<string>> {
  if (!can(credentials.role, "openTerminal") || credentials.signPrivateKey === undefined) {
    return refuse("UNAUTHORIZED", `A ${credentials.role} device cannot open a terminal.`);
  }
  const ttlMs = input.ttlMs ?? ATTACH_TICKET_DEFAULT_TTL_MS;
  if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > ATTACH_TICKET_MAX_TTL_MS) {
    return refuse("INVALID_INPUT", "The attach ticket lifetime must be 1 ms to 60 s.");
  }
  try {
    const ticket = await createAttachTicket({
      purpose: "pty",
      signPrivateKey: credentials.signPrivateKey,
      workspaceId: credentials.workspaceId,
      issuerDeviceId: credentials.deviceId,
      targetDeviceId: input.targetDeviceId,
      sessionName: input.sessionName,
      ttlMs,
      nowMs: input.nowMs,
    });
    return { data: ticket, error: null } as AppResult<string>;
  } catch {
    return refuse("INVALID_INPUT", "Could not sign an attach ticket for this session.");
  }
}

/** Everything a terminal connection needs; holds no workspace key, only what the handshake uses. */
export interface AttachPlan {
  readonly roomId: string;
  readonly identity: {
    readonly deviceId: string;
    readonly signPrivateKey: string;
    readonly signPublicKey: string;
  };
  /** The host's Ed25519 key from the control plane (or the pinned one): the runner must prove it. */
  readonly expectedRunnerSignPublicKey: string;
  readonly targetDeviceId: string;
  readonly sessionName: string;
  /** A fresh ticket per connection attempt: a ticket is single use. */
  mintTicket(): Promise<AppResult<string>>;
}

export interface CreateAttachPlanInput {
  readonly credentials: WebCredentials;
  readonly targetDeviceId: string;
  readonly sessionName: string;
  readonly runnerSignPublicKey: string;
  readonly now?: (() => number) | undefined;
}

/** Owner only. The room id is derived from the workspace key, so only workspace members compute it. */
export async function createAttachPlan(
  input: CreateAttachPlanInput,
): Promise<AppResult<AttachPlan>> {
  const { credentials } = input;
  if (
    !can(credentials.role, "openTerminal") ||
    credentials.signPrivateKey === undefined ||
    credentials.signPublicKey === undefined
  ) {
    return refuse("UNAUTHORIZED", `A ${credentials.role} device cannot open a terminal.`);
  }
  let roomId: string;
  try {
    roomId = await deriveRoomId(
      credentials.workspaceKey,
      input.targetDeviceId,
      input.sessionName,
      "pty",
    );
  } catch {
    return refuse("INVALID_INPUT", "Could not derive the relay room for this session.");
  }
  const now = input.now ?? Date.now;
  const plan: AttachPlan = {
    roomId,
    identity: {
      deviceId: credentials.deviceId,
      signPrivateKey: credentials.signPrivateKey,
      signPublicKey: credentials.signPublicKey,
    },
    expectedRunnerSignPublicKey: input.runnerSignPublicKey,
    targetDeviceId: input.targetDeviceId,
    sessionName: input.sessionName,
    mintTicket: () =>
      mintPtyTicket(credentials, {
        targetDeviceId: input.targetDeviceId,
        sessionName: input.sessionName,
        nowMs: now(),
      }),
  };
  return { data: plan, error: null } as AppResult<AttachPlan>;
}
