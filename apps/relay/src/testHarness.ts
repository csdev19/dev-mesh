import { RelayRoom } from "./room";
import type { RelayLimits, RoomSocket, RoomState, RoomStorage } from "./types";

export class FakeSocket implements RoomSocket {
  readonly sent: Uint8Array[] = [];
  closed: { code: number | undefined; reason: string | undefined } | null = null;
  accepted = false;
  tags: string[] = [];
  private attachment: unknown = null;
  /** Called with every message the relay sends to this socket. */
  onSend: ((data: Uint8Array) => void) | null = null;

  send(data: ArrayBuffer | ArrayBufferView): void {
    if (this.closed !== null) throw new Error("socket closed");
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
      : new Uint8Array(data).slice();
    this.sent.push(bytes);
    this.onSend?.(bytes);
  }
  close(code?: number, reason?: string): void {
    if (this.closed === null) this.closed = { code, reason };
  }
  accept(): void {
    this.accepted = true;
  }
  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

export class FakeStorage implements RoomStorage {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }
  async put<T>(key: string, value: T): Promise<void> {
    this.data.set(key, value);
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async setAlarm(time: number): Promise<void> {
    this.alarm = time;
  }
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
}

export class FakeState implements RoomState {
  readonly storage = new FakeStorage();
  readonly sockets: FakeSocket[] = [];
  acceptWebSocket(socket: RoomSocket, tags: string[] = []): void {
    const fake = socket as FakeSocket;
    fake.tags = tags;
    this.sockets.push(fake);
  }
  getWebSockets(tag?: string): RoomSocket[] {
    return this.sockets.filter(
      (socket) => socket.closed === null && (tag === undefined || socket.tags.includes(tag)),
    );
  }
}

export const TEST_LIMITS: RelayLimits = {
  maxBytesPerMinute: 1_000_000,
  idleTimeoutMs: 60_000,
  maxFrameBytes: 4096,
};

export interface Clock {
  now: number;
}

export function createHarness(limits: RelayLimits = TEST_LIMITS) {
  const state = new FakeState();
  const clock: Clock = { now: 1_000_000 };
  const pending: FakeSocket[] = [];
  const room = new RelayRoom(state, {
    limits,
    now: () => clock.now,
    createSocketPair: () => {
      const server = new FakeSocket();
      pending.push(server);
      return { client: {}, server };
    },
    upgradeResponse: () => new Response(null, { status: 200 }),
  });

  async function join(
    role: string | null = "runner",
    headers: Record<string, string> = { Upgrade: "websocket" },
  ) {
    const query = role === null ? "" : `?role=${role}`;
    const response = await room.fetch(
      new Request(`https://relay.test/rooms/${"a".repeat(43)}${query}`, { headers }),
    );
    return { response, server: pending[pending.length - 1] as FakeSocket };
  }

  return { room, state, clock, join };
}

/** Builds a relay envelope without sharing code with the relay under test. */
export function envelope(roleByte: number, payload: Uint8Array, declaredLength = payload.length) {
  const out = new Uint8Array(5 + payload.length);
  out[0] = roleByte;
  new DataView(out.buffer).setUint32(1, declaredLength);
  out.set(payload, 5);
  return out;
}
