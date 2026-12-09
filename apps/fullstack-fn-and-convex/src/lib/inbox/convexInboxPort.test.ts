import { describe, expect, it } from "vitest";
import { createConvexInboxPort, type ConvexLike } from "./convexInboxPort";

const auth = { workspaceId: "ws_1", tokenHash: "a".repeat(64) };
const sendInput = {
  ciphertext: "Y2lwaGVy",
  nonce: "bm9uY2U",
  keyVersion: 1,
  kind: "note" as const,
};

interface Call {
  readonly kind: "query" | "mutation";
  readonly name: string;
  readonly args: Record<string, unknown>;
}

function fakeConvex(respond: (call: Call) => unknown): { convex: ConvexLike; calls: Call[] } {
  const calls: Call[] = [];
  const run = (kind: Call["kind"]) => async (ref: unknown, args: Record<string, unknown>) => {
    const name = (ref as { [key: symbol]: string })[
      Object.getOwnPropertySymbols(ref as object)[0]!
    ]!;
    const call = { kind, name, args };
    calls.push(call);
    return respond(call);
  };
  return { convex: { query: run("query"), mutation: run("mutation") } as ConvexLike, calls };
}

describe("createConvexInboxPort", () => {
  it("sends auth and item fields to inboxItems:send and drops undefined fields", async () => {
    const { convex, calls } = fakeConvex(() => ({
      data: { id: "i1", expiresAt: 99 },
      error: null,
    }));
    const result = await createConvexInboxPort(convex).send(auth, {
      ...sendInput,
      itemId: undefined,
      expiresAt: 99,
    });
    expect(result).toEqual({ data: { id: "i1", expiresAt: 99 }, error: null });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: "mutation", name: "inboxItems:send" });
    expect(calls[0]!.args).toEqual({ ...auth, ...sendInput, expiresAt: 99 });
    expect("itemId" in calls[0]!.args).toBe(false);
  });

  it("maps a domain error envelope to a MeshError", async () => {
    const { convex } = fakeConvex(() => ({
      data: null,
      error: { code: "UNAUTHORIZED", message: "Device revoked." },
    }));
    const result = await createConvexInboxPort(convex).send(auth, sendInput);
    expect(result.data).toBeNull();
    expect(result.error).toMatchObject({ code: "UNAUTHORIZED", message: "Device revoked." });
  });

  it("passes through control-plane codes the domain union does not name", async () => {
    const { convex } = fakeConvex(() => ({
      data: null,
      error: { code: "RATE_LIMITED", message: "Too many sends." },
    }));
    const result = await createConvexInboxPort(convex).send(auth, sendInput);
    expect(result.error?.code).toBe("RATE_LIMITED");
  });

  it("reports a malformed envelope or payload instead of trusting it", async () => {
    const bad = fakeConvex(() => "nope");
    expect((await createConvexInboxPort(bad.convex).send(auth, sendInput)).error?.code).toBe(
      "INVALID_ARGUMENT",
    );
    const badData = fakeConvex(() => ({ data: { id: 5 }, error: null }));
    expect((await createConvexInboxPort(badData.convex).send(auth, sendInput)).error?.code).toBe(
      "INVALID_ARGUMENT",
    );
  });

  it("returns a network failure as a Result error, not an exception", async () => {
    const { convex } = fakeConvex(() => {
      throw new Error("Failed to fetch");
    });
    const result = await createConvexInboxPort(convex).send(auth, sendInput);
    expect(result.error?.message).toContain("Failed to fetch");
  });

  it("lists a page and validates its items", async () => {
    const item = {
      id: "i1",
      ciphertext: "Y2lwaGVy",
      nonce: "bm9uY2U",
      keyVersion: 1,
      kind: "note",
      sourceDeviceId: "d1",
      pinned: false,
      createdAt: 1,
    };
    const { convex, calls } = fakeConvex(() => ({
      data: { items: [{ ...item, hasSecretWarning: false }], nextCursor: "c2" },
      error: null,
    }));
    const result = await createConvexInboxPort(convex).list(auth, { limit: 10 });
    expect(result.data?.items).toEqual([item]);
    expect(result.data?.nextCursor).toBe("c2");
    expect(calls[0]).toMatchObject({ kind: "query", name: "inboxItems:list" });
    expect(calls[0]!.args).toEqual({ ...auth, limit: 10 });
  });

  it("maps togglePin and remove to void results", async () => {
    const { convex, calls } = fakeConvex(() => ({ data: null, error: null }));
    const port = createConvexInboxPort(convex);
    expect(await port.togglePin(auth, "i1")).toEqual({ data: undefined, error: null });
    expect(await port.remove(auth, "i1")).toEqual({ data: undefined, error: null });
    expect(calls.map((c) => c.name)).toEqual(["inboxItems:togglePin", "inboxItems:remove"]);
    expect(calls[0]!.args).toEqual({ ...auth, itemId: "i1" });
  });
});
