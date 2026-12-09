import {
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  RELAY_CLOSE_CODES,
  RELAY_CONTROL,
  RELAY_ROLE_BYTE,
} from "@dev-mesh/application";
import { describe, expect, it } from "vitest";
import {
  createDirectWsTransport,
  createRelayTransport,
  PEER_LEFT_REASON,
  type SocketLike,
  type TransportClose,
  type TransportHandlers,
} from "./transport";

class FakeSocket implements SocketLike {
  binaryType = "blob";
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Uint8Array[] = [];
  closed: { code: number | undefined; reason: string | undefined } | null = null;
  send(data: Uint8Array) {
    this.sent.push(data);
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  open() {
    this.onopen?.({});
  }
  receive(data: unknown) {
    this.onmessage?.({ data });
  }
  remoteClose(code: number, reason = "") {
    this.onclose?.({ code, reason });
  }
}

function harness() {
  const events: string[] = [];
  const payloads: Uint8Array[] = [];
  const closes: TransportClose[] = [];
  const handlers: TransportHandlers = {
    onReady: () => events.push("ready"),
    onPayload: (payload) => payloads.push(payload),
    onClose: (info) => closes.push(info),
  };
  const sockets: FakeSocket[] = [];
  const urls: string[] = [];
  const factory = (url: string) => {
    urls.push(url);
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  };
  return { events, payloads, closes, handlers, sockets, urls, factory };
}

const bytes = (...values: number[]) => new Uint8Array(values);
/** A relay control message: an envelope whose role byte is 0 (`RELAY_ROLE_BYTE.control`). */
const control = (code: number) => encodeRelayEnvelope(0 as never, bytes(code)).buffer;

describe("direct transport (Route 1)", () => {
  it("is ready when the socket opens, and wraps payloads in the relay envelope both ways", () => {
    const h = harness();
    const transport = createDirectWsTransport("wss://h.tail1.ts.net/mesh-pty", h.factory);
    transport.open(h.handlers);
    expect(h.urls).toEqual(["wss://h.tail1.ts.net/mesh-pty"]);
    expect(h.sockets[0]!.binaryType).toBe("arraybuffer");
    expect(h.events).toEqual([]);
    h.sockets[0]!.open();
    expect(h.events).toEqual(["ready"]);

    transport.send(bytes(1, 2, 3));
    const sent = decodeRelayEnvelope(h.sockets[0]!.sent[0]!);
    expect(sent.ok && sent.sender).toBe("browser");
    expect(sent.ok && [...sent.payload]).toEqual([1, 2, 3]);

    h.sockets[0]!.receive(encodeRelayEnvelope("runner", bytes(9, 8)).buffer);
    expect([...h.payloads[0]!]).toEqual([9, 8]);
  });

  it("ignores envelopes that are not from the runner and closes on a malformed one", () => {
    const h = harness();
    const transport = createDirectWsTransport("wss://h.tail1.ts.net/mesh-pty", h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.open();
    h.sockets[0]!.receive(encodeRelayEnvelope("browser", bytes(1)).buffer);
    expect(h.payloads).toEqual([]);
    h.sockets[0]!.receive(bytes(255).buffer);
    expect(h.closes[0]).toMatchObject({ code: 1002, reason: "bad envelope" });
  });

  it("reports a refused connection as a close that was never ready", () => {
    const h = harness();
    const transport = createDirectWsTransport("wss://h.tail1.ts.net/mesh-pty", h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.remoteClose(1006);
    expect(h.closes).toEqual([{ code: 1006, reason: "", wasReady: false }]);
    expect(h.events).toEqual([]);
  });

  it("reports a drop after ready as wasReady, exactly once", () => {
    const h = harness();
    const transport = createDirectWsTransport("wss://h.tail1.ts.net/mesh-pty", h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.open();
    h.sockets[0]!.remoteClose(1006);
    h.sockets[0]!.remoteClose(1006);
    transport.close();
    expect(h.closes).toEqual([{ code: 1006, reason: "", wasReady: true }]);
  });

  it("a text frame is a protocol error that closes the socket", () => {
    const h = harness();
    const transport = createDirectWsTransport("wss://h.tail1.ts.net/mesh-pty", h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.open();
    h.sockets[0]!.receive("hello");
    expect(h.closes[0]).toMatchObject({ code: 1002, reason: "text frame" });
    expect(h.sockets[0]!.closed?.code).toBe(1002);
  });

  it("close() closes the socket with the given code", () => {
    const h = harness();
    const transport = createDirectWsTransport("wss://h.tail1.ts.net/mesh-pty", h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.open();
    transport.close(1000, "bye");
    expect(h.sockets[0]!.closed).toEqual({ code: 1000, reason: "bye" });
  });
});

describe("relay transport (Route 2)", () => {
  const url = "wss://relay.example.com/rooms/abc?role=browser";

  it("is ready only once the relay says the runner joined", () => {
    const h = harness();
    const transport = createRelayTransport(url, h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.open();
    expect(h.events).toEqual([]);
    h.sockets[0]!.receive(control(RELAY_CONTROL.peerJoined));
    expect(h.events).toEqual(["ready"]);
  });

  it("wraps sends in an envelope with the browser role byte", () => {
    const h = harness();
    const transport = createRelayTransport(url, h.factory);
    transport.open(h.handlers);
    transport.send(bytes(5, 6));
    const sent = h.sockets[0]!.sent[0]!;
    expect(sent[0]).toBe(RELAY_ROLE_BYTE.browser);
    const decoded = decodeRelayEnvelope(sent);
    expect(decoded.ok && decoded.sender).toBe("browser");
    expect(decoded.ok && [...decoded.payload]).toEqual([5, 6]);
  });

  it("unwraps runner payloads and ignores reflections of its own frames", () => {
    const h = harness();
    const transport = createRelayTransport(url, h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.receive(control(RELAY_CONTROL.peerJoined));
    h.sockets[0]!.receive(encodeRelayEnvelope("runner", bytes(7, 7)).buffer);
    h.sockets[0]!.receive(encodeRelayEnvelope("browser", bytes(1)).buffer);
    expect(h.payloads.map((p) => [...p])).toEqual([[7, 7]]);
  });

  it("closes with going-away when the runner leaves", () => {
    const h = harness();
    const transport = createRelayTransport(url, h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.receive(control(RELAY_CONTROL.peerJoined));
    h.sockets[0]!.receive(control(RELAY_CONTROL.peerLeft));
    expect(h.closes).toEqual([{ code: 1001, reason: PEER_LEFT_REASON, wasReady: true }]);
  });

  it("treats a malformed envelope as a protocol error", () => {
    const h = harness();
    const transport = createRelayTransport(url, h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.receive(bytes(250, 1, 2).buffer);
    expect(h.closes[0]).toMatchObject({ code: 1002, reason: "bad envelope" });
  });

  it("surfaces relay close codes untouched", () => {
    const h = harness();
    const transport = createRelayTransport(url, h.factory);
    transport.open(h.handlers);
    h.sockets[0]!.remoteClose(RELAY_CLOSE_CODES.roomFull, "full");
    expect(h.closes).toEqual([{ code: 4409, reason: "full", wasReady: false }]);
  });
});
