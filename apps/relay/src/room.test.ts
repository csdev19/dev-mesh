import { describe, expect, it, vi } from "vitest";
import { createHarness, envelope } from "./testHarness";
import { RelayRoom } from "./room";

const RUNNER = 1;
const BROWSER = 2;
const payload = (...bytes: number[]) => new Uint8Array(bytes);

async function pair(harness = createHarness()) {
  const runner = await harness.join("runner");
  const browser = await harness.join("browser");
  return { ...harness, runner: runner.server, browser: browser.server };
}

describe("RelayRoom forwarding", () => {
  it("forwards frames byte for byte, in order, to the other peer only", async () => {
    const { room, runner, browser } = await pair();
    const frames = [
      envelope(BROWSER, payload(0x10, 1, 2, 3)),
      envelope(BROWSER, payload(9, 9, 9, 9, 9)),
    ];
    for (const frame of frames) await room.webSocketMessage(browser, frame.buffer as ArrayBuffer);
    const received = runner.sent.filter((bytes) => bytes[0] === BROWSER);
    expect(received).toEqual(frames);
    expect(browser.sent.filter((bytes) => bytes[0] === RUNNER)).toEqual([]);

    const reply = envelope(RUNNER, payload(7, 7));
    await room.webSocketMessage(runner, reply.buffer as ArrayBuffer);
    expect(browser.sent.at(-1)).toEqual(reply);
  });

  it("drops a frame sent while nobody listens instead of buffering it", async () => {
    const harness = createHarness();
    const { server: runner } = await harness.join("runner");
    await harness.room.webSocketMessage(runner, envelope(RUNNER, payload(1)).buffer as ArrayBuffer);
    const { server: browser } = await harness.join("browser");
    expect(browser.sent.filter((bytes) => bytes[0] === RUNNER)).toEqual([]);
  });

  it("tells both peers when the other one joins and leaves", async () => {
    const { room, runner, browser } = await pair();
    const joined = new Uint8Array([0, 0, 0, 0, 1, 1]);
    expect(runner.sent).toContainEqual(joined);
    expect(browser.sent).toContainEqual(joined);
    await room.webSocketClose(browser, 1000);
    expect(runner.sent.at(-1)).toEqual(new Uint8Array([0, 0, 0, 0, 1, 2]));
  });
});

describe("RelayRoom admission", () => {
  it("rejects a third peer and a duplicate role with 4409", async () => {
    const { join } = await pair();
    const third = await join("runner");
    expect(third.server.closed?.code).toBe(4409);
    expect(third.server.accepted).toBe(true);
    const fourth = await join("browser");
    expect(fourth.server.closed?.code).toBe(4409);
  });

  it("lets a role be taken again once its holder is gone", async () => {
    const { room, join, runner } = await pair();
    await room.webSocketClose(runner, 1000);
    const again = await join("runner");
    expect(again.server.closed).toBeNull();
  });

  it("answers 426 without an upgrade and 400 without a valid role", async () => {
    const { join } = createHarness();
    expect((await join("runner", {})).response.status).toBe(426);
    expect((await join(null)).response.status).toBe(400);
    expect((await join("admin")).response.status).toBe(400);
  });
});

describe("RelayRoom validation", () => {
  it("closes a peer that sends text, a wrong role byte or a bad envelope", async () => {
    const cases: Array<[string, string | ArrayBuffer, number]> = [
      ["text", "hello", 1003],
      ["wrong role", envelope(RUNNER, payload(1)).buffer as ArrayBuffer, 1008],
      ["control role", envelope(0, payload(1)).buffer as ArrayBuffer, 1008],
      ["bad length", envelope(BROWSER, payload(1, 2), 9).buffer as ArrayBuffer, 1002],
      ["too short", new Uint8Array([BROWSER, 0]).buffer as ArrayBuffer, 1002],
    ];
    for (const [, message, code] of cases) {
      const { room, browser } = await pair();
      await room.webSocketMessage(browser, message);
      expect(browser.closed?.code).toBe(code);
    }
  });

  it("closes a peer that exceeds the frame size limit", async () => {
    const { room, browser, runner } = await pair();
    await room.webSocketMessage(
      browser,
      envelope(BROWSER, new Uint8Array(4091)).buffer as ArrayBuffer,
    );
    expect(browser.closed).toBeNull();
    await room.webSocketMessage(
      browser,
      envelope(BROWSER, new Uint8Array(4091 + 1)).buffer as ArrayBuffer,
    );
    expect(browser.closed?.code).toBe(1009);
    expect(runner.sent.filter((bytes) => bytes[0] === BROWSER)).toHaveLength(1);
  });
});

describe("RelayRoom quota and idle timeout", () => {
  it("enforces a per-room bandwidth bucket shared by both directions", async () => {
    const { room, runner, browser } = await pair(
      createHarness({ maxBytesPerMinute: 1000, idleTimeoutMs: 60_000, maxFrameBytes: 4096 }),
    );
    const frame = (role: number) => envelope(role, new Uint8Array(395)).buffer as ArrayBuffer; // 400 bytes
    await room.webSocketMessage(browser, frame(BROWSER));
    await room.webSocketMessage(runner, frame(RUNNER));
    expect(browser.closed).toBeNull();
    expect(runner.closed).toBeNull();
    await room.webSocketMessage(browser, frame(BROWSER));
    expect(browser.closed?.code).toBe(4429);
  });

  it("refills the bucket over time", async () => {
    const { room, browser, clock } = await pair(
      createHarness({ maxBytesPerMinute: 1000, idleTimeoutMs: 600_000, maxFrameBytes: 4096 }),
    );
    const frame = envelope(BROWSER, new Uint8Array(395)).buffer as ArrayBuffer;
    await room.webSocketMessage(browser, frame);
    await room.webSocketMessage(browser, frame);
    clock.now += 30_000; // refills 500 bytes
    await room.webSocketMessage(browser, frame);
    expect(browser.closed).toBeNull();
  });

  it("closes both peers with 4408 after the idle window, and not before", async () => {
    const { room, runner, browser, clock, state } = await pair();
    expect(state.storage.alarm).toBe(clock.now + 60_000);
    clock.now += 59_000;
    await room.alarm();
    expect(runner.closed).toBeNull();
    clock.now += 2_000;
    await room.alarm();
    expect(runner.closed?.code).toBe(4408);
    expect(browser.closed?.code).toBe(4408);
  });

  it("treats traffic as activity and reschedules the alarm", async () => {
    const { room, runner, browser, clock, state } = await pair();
    clock.now += 50_000;
    await room.webSocketMessage(browser, envelope(BROWSER, payload(1)).buffer as ArrayBuffer);
    clock.now += 50_000; // 100 s after connect, 50 s after the frame
    await room.alarm();
    expect(runner.closed).toBeNull();
    expect(state.storage.alarm).toBe(clock.now + 10_000);
  });

  it("remembers activity across hibernation", async () => {
    const { room, state, clock, runner, browser } = await pair();
    clock.now += 40_000;
    await room.webSocketMessage(browser, envelope(BROWSER, payload(1)).buffer as ArrayBuffer);
    // A new instance (memory lost) sharing the same storage and sockets.
    const woken = new RelayRoom(state, {
      limits: { maxBytesPerMinute: 1_000_000, idleTimeoutMs: 60_000, maxFrameBytes: 4096 },
      now: () => clock.now,
    });
    clock.now += 61_000;
    await woken.alarm();
    expect(runner.closed?.code).toBe(4408);
  });

  it("recovers roles from attachments and keeps forwarding after hibernation", async () => {
    const { state, clock, runner, browser } = await pair();
    const woken = new RelayRoom(state, {
      limits: { maxBytesPerMinute: 1_000_000, idleTimeoutMs: 60_000, maxFrameBytes: 4096 },
      now: () => clock.now,
    });
    const frame = envelope(BROWSER, payload(5, 5));
    await woken.webSocketMessage(browser, frame.buffer as ArrayBuffer);
    expect(runner.sent.at(-1)).toEqual(frame);
  });

  it("does nothing on an alarm when the room is empty and clears it on the last close", async () => {
    const { room, state, runner, browser } = await pair();
    await room.webSocketClose(runner, 1000);
    expect(state.storage.alarm).not.toBeNull();
    await room.webSocketClose(browser, 1006);
    expect(browser.closed?.code).toBe(1000);
    expect(state.storage.alarm).toBeNull();
    await room.alarm();
  });
});

describe("RelayRoom privacy", () => {
  it("never logs and stores nothing but a timestamp", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    const { room, runner, browser, state } = await pair();
    const secret = new TextEncoder().encode("super-secret-keystrokes");
    await room.webSocketMessage(browser, envelope(BROWSER, secret).buffer as ArrayBuffer);
    await room.webSocketMessage(browser, "oops");
    await room.webSocketError(runner);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect([...state.storage.data.keys()]).toEqual(["lastActivityMs"]);
    expect(typeof state.storage.data.get("lastActivityMs")).toBe("number");
    spies.forEach((spy) => spy.mockRestore());
  });
});
