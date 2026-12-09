import { describe, expect, it } from "vitest";
import { handleRequest } from "./router";
import type { RelayEnv } from "./types";

function makeEnv() {
  const calls: Array<{ name: string; url: string }> = [];
  const env: RelayEnv = {
    RELAY_ROOM: {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: async (request) => {
          calls.push({ name: String(id), url: request.url });
          return new Response("room", { status: 200 });
        },
      }),
    },
  };
  return { env, calls };
}

const ID = "k".repeat(43);
const upgrade = { Upgrade: "websocket" };
const get = (path: string, init: RequestInit = {}) =>
  new Request(`https://relay.test${path}`, { headers: upgrade, ...init });

describe("relay router", () => {
  it("serves /healthz", async () => {
    const { env } = makeEnv();
    const response = await handleRequest(new Request("https://relay.test/healthz"), env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(
      (await handleRequest(new Request("https://relay.test/healthz", { method: "POST" }), env))
        .status,
    ).toBe(405);
  });

  it("routes a valid room to the Durable Object named by the room id", async () => {
    const { env, calls } = makeEnv();
    const response = await handleRequest(get(`/rooms/${ID}?role=runner`), env);
    expect(response.status).toBe(200);
    expect(calls).toEqual([{ name: ID, url: `https://relay.test/rooms/${ID}?role=runner` }]);
  });

  it("rejects bad room ids before creating any Durable Object", async () => {
    const { env, calls } = makeEnv();
    for (const id of [
      "short",
      "a".repeat(129),
      "a".repeat(30) + "!",
      `${"a".repeat(30)}/x`,
      "..%2F..",
      "",
    ]) {
      expect((await handleRequest(get(`/rooms/${id}?role=runner`), env)).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it("requires a role, a GET and an upgrade", async () => {
    const { env, calls } = makeEnv();
    expect((await handleRequest(get(`/rooms/${ID}`), env)).status).toBe(400);
    expect((await handleRequest(get(`/rooms/${ID}?role=root`), env)).status).toBe(400);
    expect(
      (await handleRequest(get(`/rooms/${ID}?role=runner`, { method: "POST" }), env)).status,
    ).toBe(405);
    expect(
      (await handleRequest(new Request(`https://relay.test/rooms/${ID}?role=runner`), env)).status,
    ).toBe(426);
    expect(calls).toEqual([]);
  });

  it("answers 404 elsewhere", async () => {
    const { env } = makeEnv();
    expect((await handleRequest(get("/"), env)).status).toBe(404);
    expect((await handleRequest(get("/admin"), env)).status).toBe(404);
  });
});
