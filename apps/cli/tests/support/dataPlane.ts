import {
  createAttachTicket,
  createInitiatorHandshake,
  createNonceCache,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  encodeResizePayload,
  type ActionSignerKey,
  type Frame,
  type SecureChannel,
} from "@dev-mesh/application";
import { generateSigningKeypair, type KeypairStrings } from "@dev-mesh/crypto";
import {
  AttachHost,
  PTY_STREAM_ID,
  type AttachHostDeps,
  type DataSocket,
  type SocketHandler,
} from "../../src/dataPlane/attachHost";
import { DEFAULT_DATA_PLANE_POLICY, type DataPlanePolicy } from "../../src/dataPlane/policy";
import type { PtyFactory, PtyHandlers, PtySpec } from "../../src/dataPlane/pty";

export const NOW = 1_800_000_000_000;
export const WORKSPACE_ID = "ws_1";
export const RUNNER_ID = "dev_runner";
export const BROWSER_ID = "dev_browser";
export const SESSION = "dev-main";

const realSetImmediate = setImmediate;
export const turn = (): Promise<void> => new Promise((resolve) => realSetImmediate(resolve));

/** Polls `condition` on event-loop turns; no wall-clock sleeps in the happy path. */
export async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    if (condition()) return;
    await turn();
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export interface World {
  readonly runner: KeypairStrings;
  readonly browser: KeypairStrings;
  readonly stranger: KeypairStrings;
  readonly owners: readonly ActionSignerKey[];
  readonly workspaceKey: string;
}

export async function makeWorld(): Promise<World> {
  const [runner, browser, stranger] = await Promise.all([
    generateSigningKeypair(),
    generateSigningKeypair(),
    generateSigningKeypair(),
  ]);
  return {
    runner,
    browser,
    stranger,
    workspaceKey: "A".repeat(43),
    owners: [{ deviceId: BROWSER_ID, signPublicKey: browser.publicKey, role: "owner" }],
  };
}

export function openPolicy(overrides: Partial<DataPlanePolicy> = {}): DataPlanePolicy {
  return {
    ...DEFAULT_DATA_PLANE_POLICY,
    enabled: true,
    allowPty: true,
    allowedSessions: ["dev-*"],
    ...overrides,
  };
}

export class FakePty {
  readonly writes: Uint8Array[] = [];
  readonly resizes: { cols: number; rows: number }[] = [];
  kills = 0;
  constructor(
    readonly spec: PtySpec,
    readonly handlers: PtyHandlers,
  ) {}
  emit(text: string | Uint8Array): void {
    this.handlers.onData(typeof text === "string" ? new TextEncoder().encode(text) : text);
  }
  exit(code: number | null): void {
    this.handlers.onExit(code);
  }
  get written(): string {
    return this.writes.map((w) => new TextDecoder().decode(w)).join("");
  }
}

export function fakePtyFactory(): { factory: PtyFactory; ptys: FakePty[] } {
  const ptys: FakePty[] = [];
  const factory: PtyFactory = (spec, handlers) => {
    const pty = new FakePty(spec, handlers);
    ptys.push(pty);
    return {
      write: (data) => void pty.writes.push(data),
      resize: (cols, rows) => void pty.resizes.push({ cols, rows }),
      kill: () => void (pty.kills += 1),
    };
  };
  return { factory, ptys };
}

export class FakeSocket implements DataSocket {
  readonly sent: Uint8Array[] = [];
  closed: { code: number; reason: string } | null = null;
  buffered = 0;
  constructor(readonly remoteAddress = "100.64.0.9") {}
  send(bytes: Uint8Array): void {
    this.sent.push(bytes);
  }
  close(code: number, reason: string): void {
    this.closed ??= { code, reason };
  }
  bufferedAmount(): number {
    return this.buffered;
  }
}

export interface HostFixture {
  readonly host: AttachHost;
  readonly world: World;
  readonly ptys: FakePty[];
  readonly logs: string[];
  policy: DataPlanePolicy;
  existing: Set<string>;
  now: number;
}

export async function makeHost(
  overrides: Partial<AttachHostDeps> & { policy?: DataPlanePolicy; world?: World } = {},
): Promise<HostFixture> {
  const world = overrides.world ?? (await makeWorld());
  const { factory, ptys } = fakePtyFactory();
  const logs: string[] = [];
  const fixture: HostFixture = {
    world,
    ptys,
    logs,
    policy: overrides.policy ?? openPolicy(),
    existing: new Set([SESSION, "private"]),
    now: NOW,
    host: undefined as unknown as AttachHost,
  };
  const { policy: _policy, world: _world, ...rest } = overrides;
  (fixture as { host: AttachHost }).host = new AttachHost({
    identity: {
      workspaceId: WORKSPACE_ID,
      deviceId: RUNNER_ID,
      signPrivateKey: world.runner.privateKey,
      signPublicKey: world.runner.publicKey,
      workspaceKey: world.workspaceKey,
    },
    ownerKeys: () => world.owners,
    nonces: createNonceCache(),
    policy: () => fixture.policy,
    now: () => fixture.now,
    ptyFactory: factory,
    sessionExists: async (name) => fixture.existing.has(name),
    env: { PATH: "/usr/bin", HOME: "/home/x", DEV_MESH_SECRET: "must-not-leak" },
    log: { info: (l) => logs.push(l), warn: (l) => logs.push(l) },
    ...rest,
  });
  return fixture;
}

export function mintTicket(
  world: World,
  options: {
    signWith?: KeypairStrings;
    sessionName?: string;
    targetDeviceId?: string;
    nowMs?: number;
  } = {},
): Promise<string> {
  return createAttachTicket({
    signPrivateKey: (options.signWith ?? world.browser).privateKey,
    workspaceId: WORKSPACE_ID,
    issuerDeviceId: BROWSER_ID,
    targetDeviceId: options.targetDeviceId ?? RUNNER_ID,
    purpose: "pty",
    sessionName: options.sessionName ?? SESSION,
    nowMs: options.nowMs ?? NOW,
  });
}

/** Browser side of one connection, over any transport that moves envelope payloads. */
export class BrowserClient {
  channel: SecureChannel | null = null;
  readonly frames: Frame[] = [];
  private cursor = 0;

  private constructor(
    private readonly sendPayload: (payload: Uint8Array) => void,
    private readonly received: () => Uint8Array[],
    private readonly initiator: ReturnType<typeof createInitiatorHandshake>,
  ) {}

  static async create(
    world: World,
    roomId: string,
    wire: { send: (payload: Uint8Array) => void; received: () => Uint8Array[] },
    options: { ticket?: string; ticketOptions?: Parameters<typeof mintTicket>[1] } = {},
  ): Promise<BrowserClient> {
    const initiator = createInitiatorHandshake({
      roomId,
      identity: {
        deviceId: BROWSER_ID,
        signPrivateKey: world.browser.privateKey,
        signPublicKey: world.browser.publicKey,
      },
      expectedRunnerSignPublicKey: world.runner.publicKey,
      ticket: options.ticket ?? (await mintTicket(world, options.ticketOptions)),
    });
    return new BrowserClient(wire.send, wire.received, initiator);
  }

  /** Sends the hello, then the auth message, without waiting for the confirmation. */
  async attempt(): Promise<void> {
    await this.hello();
    await until(() => this.received().length >= 1, "challenge");
    const challenge = await this.initiator.receive(this.received()[0] as Uint8Array);
    if (challenge.ok && challenge.reply !== null) this.sendPayload(challenge.reply);
  }

  async hello(): Promise<void> {
    this.sendPayload(await this.initiator.start());
  }

  /** Runs the whole handshake; resolves once the secure channel exists. */
  async handshake(): Promise<void> {
    await this.hello();
    await until(() => this.received().length >= 1, "challenge");
    const challenge = await this.initiator.receive(this.received()[0] as Uint8Array);
    if (!challenge.ok || challenge.reply === null) throw new Error("challenge rejected");
    this.sendPayload(challenge.reply);
    await until(() => this.received().length >= 2, "confirm");
    const confirmed = await this.initiator.receive(this.received()[1] as Uint8Array);
    if (!confirmed.ok || confirmed.channel === null) throw new Error("confirm rejected");
    this.channel = confirmed.channel;
    this.cursor = 2;
  }

  async send(frame: Partial<Frame> & Pick<Frame, "type">): Promise<void> {
    if (this.channel === null) throw new Error("no channel");
    this.sendPayload(
      await this.channel.seal({
        channel: "pty",
        streamId: PTY_STREAM_ID,
        payload: new Uint8Array(0),
        ...frame,
      }),
    );
  }

  open(cols: number, rows: number): Promise<void> {
    return this.send({ type: "open", payload: encodeResizePayload(cols, rows) });
  }

  /** Opens every payload that arrived since the last call. */
  async drain(): Promise<Frame[]> {
    if (this.channel === null) throw new Error("no channel");
    const out: Frame[] = [];
    const all = this.received();
    while (this.cursor < all.length) {
      const opened = await this.channel.open(all[this.cursor++] as Uint8Array);
      if (opened.ok) {
        out.push(opened.frame);
        this.frames.push(opened.frame);
      }
    }
    return out;
  }

  async waitForFrame(type: Frame["type"]): Promise<Frame> {
    const found = (): Frame | undefined => this.frames.find((f) => f.type === type);
    const deadline = performance.now() + 10_000;
    while (found() === undefined && performance.now() < deadline) {
      await this.drain();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const frame = found();
    if (frame === undefined) throw new Error(`no ${type} frame arrived`);
    return frame;
  }

  async dataText(): Promise<string> {
    await this.drain();
    return this.frames
      .filter((f) => f.type === "data")
      .map((f) => new TextDecoder().decode(f.payload))
      .join("");
  }
}

/** A Route 1 connection: `host.acceptSocket` with a fake socket. */
export async function connectRoute1(
  fixture: HostFixture,
  options: {
    session?: string | null;
    remote?: string;
    ticket?: string;
    ticketOptions?: Parameters<typeof mintTicket>[1];
    handshake?: boolean;
  } = {},
): Promise<{ socket: FakeSocket; handler: SocketHandler; client: BrowserClient }> {
  const session = options.session === undefined ? SESSION : options.session;
  const socket = new FakeSocket(options.remote);
  const handler = fixture.host.acceptSocket(socket, session);
  const roomId = await fixture.host.roomId(session ?? SESSION);
  const client = await BrowserClient.create(
    fixture.world,
    roomId,
    {
      send: (payload) => handler.message(encodeRelayEnvelope("browser", payload)),
      received: () =>
        socket.sent.flatMap((bytes) => {
          const envelope = decodeRelayEnvelope(bytes);
          return envelope.ok && envelope.sender === "runner" ? [envelope.payload] : [];
        }),
    },
    options,
  );
  if (options.handshake !== false) await client.handshake();
  return { socket, handler, client };
}

export function bytesContain(haystack: Uint8Array, needle: string): boolean {
  const text = Buffer.from(haystack).toString("latin1");
  return text.includes(needle) || text.includes(Buffer.from(needle).toString("latin1"));
}
