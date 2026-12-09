import { generateSigningKeypair, type KeypairStrings } from "@dev-mesh/crypto";
import { createNonceCache } from "../useCases/actionAuth";
import type { ActionSignerKey } from "../useCases/actionAuth";
import { createAttachTicket } from "./attachTicket";
import {
  createInitiatorHandshake,
  createResponderHandshake,
  deriveRoomId,
  type HandshakeStep,
} from "./relayHandshake";
import type { SecureChannel } from "./ptyFrames";

export const NOW = 1_800_000_000_000;
export const WORKSPACE_ID = "ws_1";
export const RUNNER_ID = "dev_runner";
export const BROWSER_ID = "dev_browser";
export const SESSION = "main";

export interface World {
  readonly runner: KeypairStrings;
  readonly browser: KeypairStrings;
  readonly otherOwner: KeypairStrings;
  readonly owners: readonly ActionSignerKey[];
  readonly roomId: string;
  readonly workspaceKey: string;
}

export async function makeWorld(): Promise<World> {
  const [runner, browser, otherOwner] = await Promise.all([
    generateSigningKeypair(),
    generateSigningKeypair(),
    generateSigningKeypair(),
  ]);
  const workspaceKey = "A".repeat(43);
  return {
    runner,
    browser,
    otherOwner,
    workspaceKey,
    roomId: await deriveRoomId(workspaceKey, RUNNER_ID, SESSION),
    owners: [
      { deviceId: BROWSER_ID, signPublicKey: browser.publicKey, role: "owner" },
      { deviceId: "dev_other", signPublicKey: otherOwner.publicKey, role: "owner" },
    ],
  };
}

export function mintTicket(
  world: World,
  overrides: { nowMs?: number; ttlMs?: number; sessionName?: string; targetDeviceId?: string } = {},
): Promise<string> {
  return createAttachTicket({
    signPrivateKey: world.browser.privateKey,
    workspaceId: WORKSPACE_ID,
    issuerDeviceId: BROWSER_ID,
    targetDeviceId: overrides.targetDeviceId ?? RUNNER_ID,
    purpose: "pty",
    sessionName: overrides.sessionName ?? SESSION,
    ttlMs: overrides.ttlMs ?? 30_000,
    nowMs: overrides.nowMs ?? NOW,
  });
}

export function makeResponder(
  world: World,
  options: {
    roomId?: string;
    nonces?: ReturnType<typeof createNonceCache>;
    nowMs?: number;
    owners?: readonly ActionSignerKey[];
  } = {},
) {
  return createResponderHandshake({
    roomId: options.roomId ?? world.roomId,
    identity: { signPrivateKey: world.runner.privateKey, signPublicKey: world.runner.publicKey },
    ownerPublicKeys: options.owners ?? world.owners,
    expected: {
      workspaceId: WORKSPACE_ID,
      targetDeviceId: RUNNER_ID,
      purpose: "pty",
      name: SESSION,
    },
    seenNonces: options.nonces ?? createNonceCache(),
    nowMs: () => options.nowMs ?? NOW,
  });
}

export async function makeInitiator(
  world: World,
  options: { roomId?: string; ticket?: string; expectedRunner?: string } = {},
) {
  return createInitiatorHandshake({
    roomId: options.roomId ?? world.roomId,
    identity: {
      deviceId: BROWSER_ID,
      signPrivateKey: world.browser.privateKey,
      signPublicKey: world.browser.publicKey,
    },
    expectedRunnerSignPublicKey: options.expectedRunner ?? world.runner.publicKey,
    ticket: options.ticket ?? (await mintTicket(world)),
  });
}

export function expectOk(step: HandshakeStep): Extract<HandshakeStep, { ok: true }> {
  if (!step.ok) throw new Error(`handshake failed: ${step.reason} ${step.ticketReason ?? ""}`);
  return step;
}

export interface Session {
  readonly browser: SecureChannel;
  readonly runner: SecureChannel;
  readonly transcript: Uint8Array[];
}

/** Runs a full honest handshake and returns both channels plus every payload on the wire. */
export async function connect(world: World): Promise<Session> {
  const initiator = await makeInitiator(world);
  const responder = makeResponder(world);
  const transcript: Uint8Array[] = [];
  const hello = await initiator.start();
  transcript.push(hello);
  const challenge = expectOk(await responder.receive(hello)).reply!;
  transcript.push(challenge);
  const auth = expectOk(await initiator.receive(challenge)).reply!;
  transcript.push(auth);
  const done = expectOk(await responder.receive(auth));
  transcript.push(done.reply!);
  const confirmed = expectOk(await initiator.receive(done.reply!));
  return { browser: confirmed.channel!, runner: done.channel!, transcript };
}
