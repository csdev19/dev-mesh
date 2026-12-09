import { describe, expect, it, vi } from "vitest";
import {
  assertAllowedConvexUrl,
  createConvexRuntime,
  createHttpControlPlane,
  type LiveClient,
} from "./convexRuntime";

function fakeClient(): LiveClient & { closed: number } {
  const client = {
    closed: 0,
    query: vi.fn(async () => ({ data: [], error: null })),
    mutation: vi.fn(async () => ({ data: null, error: null })),
    onUpdate: vi.fn(() => () => undefined),
    close: vi.fn(() => {
      client.closed += 1;
    }),
  };
  return client as unknown as LiveClient & { closed: number };
}

describe("assertAllowedConvexUrl", () => {
  it("accepts https and local development URLs and strips a trailing slash", () => {
    expect(assertAllowedConvexUrl("https://x-1.convex.cloud/")).toBe("https://x-1.convex.cloud");
    expect(assertAllowedConvexUrl("http://localhost:3210")).toBe("http://localhost:3210");
    expect(assertAllowedConvexUrl("http://127.0.0.1:3210")).toBe("http://127.0.0.1:3210");
  });

  it("rejects plain http for a remote host and non-URLs", () => {
    expect(() => assertAllowedConvexUrl("http://evil.example.com")).toThrow(/https/);
    expect(() => assertAllowedConvexUrl("not a url")).toThrow();
  });
});

describe("createConvexRuntime", () => {
  it("never opens a client for a disallowed URL", () => {
    const connect = vi.fn(fakeClient);
    expect(() => createConvexRuntime("http://evil.example.com", {}, connect)).toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it("connects to the stored URL and exposes live subscriptions", () => {
    const client = fakeClient();
    const connect = vi.fn(() => client);
    const runtime = createConvexRuntime("https://x-1.convex.cloud/", {}, connect);
    expect(connect).toHaveBeenCalledWith("https://x-1.convex.cloud");
    expect(runtime.url).toBe("https://x-1.convex.cloud");
    runtime.plane.watchPresence({ workspaceId: "ws", tokenHash: "h" }, () => undefined);
    expect(client.onUpdate).toHaveBeenCalledTimes(1);
  });

  it("closes the client once", () => {
    const client = fakeClient();
    const runtime = createConvexRuntime("https://x-1.convex.cloud", {}, () => client);
    runtime.close();
    runtime.close();
    expect(client.closed).toBe(1);
  });
});

describe("createHttpControlPlane", () => {
  it("enforces the same URL rule", () => {
    expect(() => createHttpControlPlane("http://evil.example.com")).toThrow(/https/);
    expect(createHttpControlPlane("https://x-1.convex.cloud")).toBeDefined();
  });
});
