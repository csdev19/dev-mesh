import { describe, expect, it } from "vitest";
import {
  FrameSendError,
  MAX_FRAME_PAYLOAD_BYTES,
  MAX_FRAME_WIRE_BYTES,
  createSecureChannel,
  decodeResizePayload,
  encodeResizePayload,
  type SecureChannel,
} from "./ptyFrames";

async function aesKey(): Promise<CryptoKey> {
  return globalThis.crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
}

const ROOM = "r".repeat(43);

async function pair(roomA = ROOM, roomB = ROOM) {
  const [i2r, r2i] = await Promise.all([aesKey(), aesKey()]);
  const initiator = createSecureChannel({
    roomId: roomA,
    role: "initiator",
    sendKey: i2r,
    receiveKey: r2i,
  });
  const responder = createSecureChannel({
    roomId: roomB,
    role: "responder",
    sendKey: r2i,
    receiveKey: i2r,
  });
  return { initiator, responder, i2r, r2i };
}

const text = (value: string) => new TextEncoder().encode(value);
const frame = (payload: Uint8Array, streamId = 7) =>
  ({ channel: "pty", streamId, type: "data", payload }) as const;

async function sealed(channel: SecureChannel, payload = "ls\n") {
  return channel.seal(frame(text(payload)));
}

describe("pty frames", () => {
  it("round-trips every channel and type and increments seq", async () => {
    const { initiator, responder } = await pair();
    for (const [index, type] of (["data", "resize", "open", "close", "ping"] as const).entries()) {
      const wire = await initiator.seal({
        channel: index % 2 ? "http" : "pty",
        streamId: 9,
        type,
        payload: text("x"),
      });
      const opened = await responder.open(wire);
      expect(opened.ok && opened.frame.seq).toBe(index);
      expect(opened.ok && opened.frame.type).toBe(type);
      expect(opened.ok && opened.frame.streamId).toBe(9);
    }
  });

  it("keeps plaintext out of the wire bytes", async () => {
    const { initiator } = await pair();
    const wire = await sealed(initiator, "super-secret-keystrokes");
    expect(new TextDecoder().decode(wire)).not.toContain("secret");
  });

  it("rejects a tampered frame (ciphertext, seq, tag) and then fails closed", async () => {
    for (const offset of [1, 8, 12, -1]) {
      const { initiator, responder } = await pair();
      const wire = await sealed(initiator);
      const copy = wire.slice();
      const index = offset < 0 ? copy.length + offset : offset;
      copy[index] = (copy[index] ?? 0) ^ 0x01;
      const bad = await responder.open(copy);
      expect(bad.ok).toBe(false);
      // The honest frame is refused afterwards: any error kills the channel.
      expect(await responder.open(wire)).toEqual({ ok: false, reason: "CHANNEL_CLOSED" });
    }
  });

  it("rejects a replayed frame", async () => {
    const { initiator, responder } = await pair();
    const wire = await sealed(initiator);
    expect((await responder.open(wire)).ok).toBe(true);
    expect(await responder.open(wire)).toEqual({ ok: false, reason: "REPLAY" });
  });

  it("rejects dropped or reordered frames", async () => {
    const { initiator, responder } = await pair();
    const first = await sealed(initiator, "a");
    const second = await sealed(initiator, "b");
    expect(await responder.open(second)).toEqual({ ok: false, reason: "OUT_OF_ORDER" });
    expect(await responder.open(first)).toEqual({ ok: false, reason: "CHANNEL_CLOSED" });
  });

  it("rejects a frame replayed into another room", async () => {
    // Same keys, different room id: the AAD no longer matches.
    const { initiator, responder } = await pair(ROOM, "o".repeat(43));
    expect((await responder.open(await sealed(initiator))).ok).toBe(false);
  });

  it("rejects a frame opened with the wrong direction key", async () => {
    const { initiator, i2r } = await pair();
    const wire = await sealed(initiator);
    // An attacker or bug that decrypts with the other direction's key (or reflects the frame).
    const reflected = createSecureChannel({
      roomId: ROOM,
      role: "initiator",
      sendKey: i2r,
      receiveKey: i2r,
    });
    expect((await reflected.open(wire)).ok).toBe(false);
    const { initiator: other } = await pair();
    expect(await other.open(await sealed(other))).toMatchObject({ ok: false });
  });

  it("separates directions by key and by AAD even under the same key", async () => {
    const key = await aesKey();
    const a = createSecureChannel({
      roomId: ROOM,
      role: "initiator",
      sendKey: key,
      receiveKey: key,
    });
    const b = createSecureChannel({
      roomId: ROOM,
      role: "initiator",
      sendKey: key,
      receiveKey: key,
    });
    // Same key both ways would still reject a reflected frame: the AAD names the direction.
    expect((await b.open(await a.seal(frame(text("x"))))).ok).toBe(false);
  });

  it("enforces the maximum payload size on send and receive", async () => {
    const { initiator, responder } = await pair();
    await expect(
      initiator.seal(frame(new Uint8Array(MAX_FRAME_PAYLOAD_BYTES + 1))),
    ).rejects.toBeInstanceOf(FrameSendError);
    const biggest = await initiator.seal(frame(new Uint8Array(MAX_FRAME_PAYLOAD_BYTES)));
    expect(biggest.length).toBe(MAX_FRAME_WIRE_BYTES);
    expect((await responder.open(biggest)).ok).toBe(true);
    const oversize = new Uint8Array(MAX_FRAME_WIRE_BYTES + 1);
    oversize[0] = 0x10;
    expect(await responder.open(oversize)).toEqual({ ok: false, reason: "TOO_LARGE" });
  });

  it("keeps seq order when seals run concurrently", async () => {
    const { initiator, responder } = await pair();
    const wires = await Promise.all(
      Array.from({ length: 20 }, (_, index) => initiator.seal(frame(text(String(index))))),
    );
    for (const [index, wire] of wires.entries()) {
      const opened = await responder.open(wire);
      expect(opened.ok && new TextDecoder().decode(opened.frame.payload)).toBe(String(index));
    }
  });

  it("rejects short or mistyped payloads", async () => {
    const { responder } = await pair();
    expect(await responder.open(new Uint8Array(3))).toEqual({ ok: false, reason: "MALFORMED" });
  });

  it("round-trips resize payloads", () => {
    expect(decodeResizePayload(encodeResizePayload(120, 40))).toEqual({ cols: 120, rows: 40 });
    expect(decodeResizePayload(new Uint8Array(3))).toBeNull();
    expect(() => encodeResizePayload(0, 5)).toThrow(RangeError);
  });
});
