import { describe, expect, it } from "vitest";
import {
  RELAY_CLOSE_CODES,
  RELAY_CONTROL,
  RELAY_ENVELOPE_HEADER_BYTES,
  RELAY_ROLE_BYTE,
  ROOM_ID_PATTERN,
  createAttachTicket,
  createInitiatorHandshake,
  createNonceCache,
  createResponderHandshake,
  decodeRelayEnvelope,
  deriveRoomId,
  encodeRelayEnvelope,
  type RelayPeerRole,
  type SecureChannel,
} from "@dev-mesh/application";
import { generateSigningKeypair } from "@dev-mesh/crypto";
import {
  CLOSE,
  CONTROL_PEER_JOINED,
  CONTROL_PEER_LEFT,
  HEADER_BYTES,
  ROLE_BYTE,
  ROOM_ID_PATTERN as RELAY_ROOM_ID,
} from "./envelope";
import { createHarness, type FakeSocket } from "./testHarness";

const NOW = 1_800_000_000_000;
const SECRET = "super-secret-keystrokes-4f2a";

describe("relay wire constants match the shared protocol", () => {
  it("agree on roles, control codes, close codes and the room id rule", () => {
    expect(ROLE_BYTE).toEqual(RELAY_ROLE_BYTE);
    expect(HEADER_BYTES).toBe(RELAY_ENVELOPE_HEADER_BYTES);
    expect(CONTROL_PEER_JOINED).toBe(RELAY_CONTROL.peerJoined);
    expect(CONTROL_PEER_LEFT).toBe(RELAY_CONTROL.peerLeft);
    expect(CLOSE.idleTimeout).toBe(RELAY_CLOSE_CODES.idleTimeout);
    expect(CLOSE.roomFull).toBe(RELAY_CLOSE_CODES.roomFull);
    expect(CLOSE.quotaExceeded).toBe(RELAY_CLOSE_CODES.quotaExceeded);
    expect(RELAY_ROOM_ID.source).toBe(ROOM_ID_PATTERN.source);
  });
});

/** Wires a runner and a browser through the real room logic and runs the real handshake. */
async function run() {
  const [runnerKeys, browserKeys] = await Promise.all([
    generateSigningKeypair(),
    generateSigningKeypair(),
  ]);
  const roomId = await deriveRoomId("A".repeat(43), "dev_runner", "main");
  const harness = createHarness();
  const captured: Uint8Array[] = [];

  const send = (socket: FakeSocket, role: RelayPeerRole, payload: Uint8Array) => {
    const wire = encodeRelayEnvelope(role, payload);
    captured.push(wire);
    return harness.room.webSocketMessage(socket, wire.buffer as ArrayBuffer);
  };

  const { server: runnerSocket } = await harness.join("runner");
  const { server: browserSocket } = await harness.join("browser");

  let runnerChannel: SecureChannel | null = null;
  let browserChannel: SecureChannel | null = null;
  const runnerReceived: string[] = [];
  const browserReceived: string[] = [];

  const responder = createResponderHandshake({
    roomId,
    identity: { signPrivateKey: runnerKeys.privateKey, signPublicKey: runnerKeys.publicKey },
    ownerPublicKeys: [
      { deviceId: "dev_browser", signPublicKey: browserKeys.publicKey, role: "owner" },
    ],
    expected: { workspaceId: "ws_1", targetDeviceId: "dev_runner", purpose: "pty", name: "main" },
    seenNonces: createNonceCache(),
    nowMs: () => NOW,
  });
  const initiator = createInitiatorHandshake({
    roomId,
    identity: {
      deviceId: "dev_browser",
      signPrivateKey: browserKeys.privateKey,
      signPublicKey: browserKeys.publicKey,
    },
    expectedRunnerSignPublicKey: runnerKeys.publicKey,
    ticket: await createAttachTicket({
      signPrivateKey: browserKeys.privateKey,
      workspaceId: "ws_1",
      issuerDeviceId: "dev_browser",
      targetDeviceId: "dev_runner",
      purpose: "pty",
      sessionName: "main",
      nowMs: NOW,
    }),
  });

  const textOf = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = (work: () => Promise<void>) => {
    chain = chain.then(work);
  };

  runnerSocket.onSend = (bytes) =>
    enqueue(async () => {
      const decoded = decodeRelayEnvelope(bytes);
      if (!decoded.ok || decoded.sender === "relay") return;
      if (runnerChannel !== null) {
        const opened = await runnerChannel.open(decoded.payload);
        if (opened.ok) {
          runnerReceived.push(textOf(opened.frame.payload));
          await send(
            runnerSocket,
            "runner",
            await runnerChannel.seal({
              channel: "pty",
              streamId: 1,
              type: "data",
              payload: new TextEncoder().encode(`echo ${textOf(opened.frame.payload)}`),
            }),
          );
        }
        return;
      }
      const step = await responder.receive(decoded.payload);
      if (!step.ok) throw new Error(step.reason);
      if (step.reply !== null) await send(runnerSocket, "runner", step.reply);
      if (step.channel !== null) runnerChannel = step.channel;
    });

  browserSocket.onSend = (bytes) =>
    enqueue(async () => {
      const decoded = decodeRelayEnvelope(bytes);
      if (!decoded.ok) return;
      if (decoded.sender === "relay") {
        if (decoded.payload[0] === RELAY_CONTROL.peerJoined && browserChannel === null) {
          await send(browserSocket, "browser", await initiator.start());
        }
        return;
      }
      if (browserChannel !== null) {
        const opened = await browserChannel.open(decoded.payload);
        if (opened.ok) browserReceived.push(textOf(opened.frame.payload));
        return;
      }
      const step = await initiator.receive(decoded.payload);
      if (!step.ok) throw new Error(step.reason);
      if (step.reply !== null) await send(browserSocket, "browser", step.reply);
      if (step.channel !== null) browserChannel = step.channel;
    });

  return {
    harness,
    captured,
    runnerSocket,
    browserSocket,
    send,
    browserReceived,
    runnerReceived,
    getBrowser: () => browserChannel,
    getRunner: () => runnerChannel,
    settle: () => chain,
    roomId,
  };
}

describe("end to end through the relay room", () => {
  it("authenticates, derives keys and carries encrypted frames the relay cannot read", async () => {
    const world = await run();
    // Both sockets joined before the handlers were attached: replay the peer-joined notice.
    world.browserSocket.onSend?.(new Uint8Array([0, 0, 0, 0, 1, 1]));
    await settleUntil(
      () => world.getBrowser() !== null && world.getRunner() !== null,
      world.settle,
    );

    const typed = await world.getBrowser()!.seal({
      channel: "pty",
      streamId: 1,
      type: "data",
      payload: new TextEncoder().encode(SECRET),
    });
    await world.send(world.browserSocket, "browser", typed);
    await settleUntil(() => world.browserReceived.length === 1, world.settle);

    expect(world.runnerReceived).toEqual([SECRET]);
    expect(world.browserReceived).toEqual([`echo ${SECRET}`]);

    // What the relay handled is only handshake messages and ciphertext.
    const everything = world.captured.map((bytes) => String.fromCharCode(...bytes)).join("");
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain("dev_runner");
    expect(everything).not.toContain("main");
    expect(world.harness.state.storage.data.size).toBe(1);
  });
});

async function settleUntil(
  condition: () => boolean,
  settle: () => Promise<unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await settle();
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not reached");
}
