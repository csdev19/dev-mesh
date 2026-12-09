import {
  RELAY_CLOSE_CODES,
  RELAY_CONTROL,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
} from "@dev-mesh/application";
import { describe, expect, it } from "vitest";
import { RelayClient, relayEndpointUrl } from "../src/dataPlane/relayClient";
import type { RelayCallbacks, RelayConnection, RelayConnector } from "../src/dataPlane/relayClient";
import { DATA_PLANE_CLOSE } from "../src/dataPlane/attachHost";
import { BrowserClient, SESSION, bytesContain, makeHost, until } from "./support/dataPlane";

/** One runner seat on the fake relay. */
class FakeSeat implements RelayConnection {
  readonly toRunner: Uint8Array[] = [];
  readonly fromRunner: Uint8Array[] = [];
  closedBy: { code: number; reason: string } | null = null;
  constructor(
    readonly url: string,
    readonly callbacks: RelayCallbacks,
  ) {}
  send(bytes: Uint8Array): void {
    this.fromRunner.push(bytes);
  }
  close(code: number, reason: string): void {
    this.closedBy ??= { code, reason };
  }
  bufferedAmount(): number {
    return 0;
  }
  /** The relay announces the browser joined the room. */
  peerJoined(): void {
    this.callbacks.onMessage(
      encodeRelayEnvelope("relay", new Uint8Array([RELAY_CONTROL.peerJoined])),
    );
  }
  peerLeft(): void {
    this.callbacks.onMessage(
      encodeRelayEnvelope("relay", new Uint8Array([RELAY_CONTROL.peerLeft])),
    );
  }
  fromBrowser(payload: Uint8Array): void {
    this.callbacks.onMessage(encodeRelayEnvelope("browser", payload));
  }
  /** What the browser would see: runner payloads only. */
  get browserInbox(): Uint8Array[] {
    return this.fromRunner.flatMap((bytes) => {
      const decoded = decodeRelayEnvelope(bytes);
      return decoded.ok && decoded.sender === "runner" ? [decoded.payload] : [];
    });
  }
}

class FakeRelay {
  readonly seats: FakeSeat[] = [];
  readonly connector: RelayConnector = (url, callbacks) => {
    const seat = new FakeSeat(url, callbacks);
    this.seats.push(seat);
    // The socket opens on the next turn, like a real one.
    queueMicrotask(() => callbacks.onOpen());
    return seat;
  };
  last(): FakeSeat {
    const seat = this.seats.at(-1);
    if (seat === undefined) throw new Error("no seat yet");
    return seat;
  }
}

const RELAY_URL = "https://relay.example.test";
const FAST = {
  baseDelayMs: 1,
  maxDelayMs: 4,
  seatHeldMinMs: 2,
  seatHeldSpreadMs: 2,
  quotaDelayMs: 5,
  random: () => 0.5,
};

async function setup(tuning: Record<string, unknown> = FAST) {
  const fx = await makeHost();
  const relay = new FakeRelay();
  const logs: string[] = [];
  const client = new RelayClient({
    host: fx.host,
    relayUrl: RELAY_URL,
    connector: relay.connector,
    log: { info: (l) => logs.push(l), warn: (l) => logs.push(l) },
    tuning,
  });
  return { fx, relay, client, logs };
}

describe("relayEndpointUrl", () => {
  it("keeps only origin and path of the base URL", () => {
    expect(relayEndpointUrl("https://relay.example.test")).toBe("wss://relay.example.test/");
    expect(relayEndpointUrl("https://u:p@relay.example.test/base?x=1#h")).toBe(
      "wss://relay.example.test/base",
    );
  });
});

describe("relay client", () => {
  it("opens one runner seat per session in the derived room, and publishes only the relay base URL", async () => {
    const { fx, relay, client } = await setup();
    const endpoints = await client.sync([SESSION, "dev-two"]);
    expect(relay.seats).toHaveLength(2);
    const room = await fx.host.roomId(SESSION);
    expect(relay.seats[0]?.url).toBe(`wss://relay.example.test/rooms/${room}?role=runner`);
    // The room id is derived from the workspace key and must never reach Convex.
    expect(endpoints.get(SESSION)).toBe(relayEndpointUrl(RELAY_URL));
    expect(endpoints.get(SESSION)).toBe("wss://relay.example.test/");
    for (const url of endpoints.values()) {
      expect(url).not.toContain(room);
      expect(url).not.toContain("/rooms/");
      expect(url).not.toContain("role=");
    }
    // A second sync with the same names keeps the seats; dropping a name closes its seat.
    await client.sync([SESSION, "dev-two"]);
    expect(relay.seats).toHaveLength(2);
    await client.sync([SESSION]);
    expect(relay.seats[1]?.closedBy?.code).toBe(1000);
    expect(client.seatCount).toBe(1);
    client.stop();
    expect(relay.seats[0]?.closedBy).not.toBeNull();
    expect(client.seatCount).toBe(0);
  });

  it("pairs with a browser: handshake, attach, E2EE frames, then peer left detaches", async () => {
    const { fx, relay, client } = await setup();
    await client.sync([SESSION]);
    const seat = relay.last();
    seat.peerJoined();
    const room = await fx.host.roomId(SESSION);
    const browser = await BrowserClient.create(fx.world, room, {
      send: (payload) => seat.fromBrowser(payload),
      received: () => seat.browserInbox,
    });
    await browser.handshake();
    await browser.open(90, 30);
    await browser.waitForFrame("open");
    expect(fx.ptys).toHaveLength(1);
    expect(fx.ptys[0]?.spec).toMatchObject({ cols: 90, rows: 30 });
    fx.ptys[0]?.emit("RELAY-SECRET");
    await until(() => seat.fromRunner.length >= 4, "output");
    expect(await browser.dataText()).toBe("RELAY-SECRET");
    for (const bytes of seat.fromRunner) expect(bytesContain(bytes, "RELAY-SECRET")).toBe(false);

    seat.peerLeft();
    expect(fx.ptys[0]?.kills).toBe(1);
    expect(fx.host.attachedClients).toBe(0);
    client.stop();
  });

  it("serves a second browser after the first leaves (fresh handshake, fresh ticket)", async () => {
    const { fx, relay, client } = await setup();
    await client.sync([SESSION]);
    const seat = relay.last();
    const room = await fx.host.roomId(SESSION);
    for (let round = 0; round < 2; round += 1) {
      seat.peerJoined();
      const sentBefore = seat.browserInbox.length;
      const browser = await BrowserClient.create(fx.world, room, {
        send: (payload) => seat.fromBrowser(payload),
        received: () => seat.browserInbox.slice(sentBefore),
      });
      await browser.handshake();
      await browser.open(80, 24);
      await browser.waitForFrame("open");
      seat.peerLeft();
    }
    expect(fx.ptys).toHaveLength(2);
    client.stop();
  });

  it("leaves the room and reconnects after an unauthorised client (the relay cannot carry close codes)", async () => {
    const { relay, client } = await setup();
    await client.sync([SESSION]);
    const first = relay.last();
    first.peerJoined();
    first.fromBrowser(new Uint8Array([1, 2, 3]));
    await until(() => first.closedBy !== null, "seat left");
    expect(first.closedBy?.code).toBe(DATA_PLANE_CLOSE.unauthorized);
    await until(() => relay.seats.length === 2, "reconnect");
    client.stop();
  });

  it("retries a held seat (4409) with jitter, and sits down again after idle (4408)", async () => {
    const { relay, client } = await setup();
    await client.sync([SESSION]);
    relay.last().callbacks.onClose(RELAY_CLOSE_CODES.roomFull);
    await until(() => relay.seats.length === 2, "retry after 4409");
    relay.last().callbacks.onClose(RELAY_CLOSE_CODES.idleTimeout);
    await until(() => relay.seats.length === 3, "retry after 4408");
    client.stop();
  });

  it("waits for the quota delay after 4429", async () => {
    const { relay, client, logs } = await setup({ ...FAST, quotaDelayMs: 40 });
    await client.sync([SESSION]);
    const started = performance.now();
    relay.last().callbacks.onClose(RELAY_CLOSE_CODES.quotaExceeded);
    await until(() => relay.seats.length === 2, "retry after 4429");
    expect(performance.now() - started).toBeGreaterThanOrEqual(35);
    expect(logs.join("\n")).toContain("quota");
    client.stop();
  });

  it("backs off exponentially after network failures", async () => {
    const times: number[] = [];
    const { relay, client } = await setup({
      ...FAST,
      baseDelayMs: 20,
      maxDelayMs: 80,
      random: () => 1,
    });
    await client.sync([SESSION]);
    times.push(performance.now());
    for (let i = 0; i < 3; i += 1) {
      relay.last().callbacks.onClose(1006);
      await until(() => relay.seats.length === i + 2, "reconnect");
      times.push(performance.now());
    }
    const gaps = times.slice(1).map((t, i) => t - (times[i] as number));
    // 20 ms, 40 ms, then the 80 ms cap (jitter factor 1).
    expect(gaps[0]).toBeGreaterThanOrEqual(15);
    expect(gaps[1]).toBeGreaterThanOrEqual(30);
    expect(gaps[2]).toBeGreaterThanOrEqual(60);
    expect(gaps[2]).toBeGreaterThan(gaps[0] as number);
    client.stop();
  });

  it("does not reconnect after stop", async () => {
    const { relay, client } = await setup();
    await client.sync([SESSION]);
    const seat = relay.last();
    client.stop();
    seat.callbacks.onClose(1006);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(relay.seats).toHaveLength(1);
  });
});
