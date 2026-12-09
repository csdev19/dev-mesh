/**
 * The slice of the Workers runtime the relay touches, declared structurally so the room logic
 * runs in plain Node tests against an in-memory pair as well as inside a Durable Object.
 */
export interface RoomSocket {
  send(data: ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  accept(): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface RoomStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface RoomState {
  acceptWebSocket(socket: RoomSocket, tags?: string[]): void;
  getWebSockets(tag?: string): RoomSocket[];
  readonly storage: RoomStorage;
}

export interface RoomNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

export interface RelayEnv {
  readonly RELAY_ROOM: RoomNamespace;
}

export interface RelayLimits {
  /** Token bucket capacity and per-minute refill, both directions of one room together. */
  readonly maxBytesPerMinute: number;
  readonly idleTimeoutMs: number;
  /** Largest accepted WebSocket message, envelope included. */
  readonly maxFrameBytes: number;
}
