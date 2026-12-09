import { getFunctionName } from "convex/server";
import { describe, expect, it } from "vitest";
import { makeAction, makeRun } from "../../test/actionFixtures";
import { createWebControlPlane, type ConvexLike } from "./controlPlane";

const auth = { workspaceId: "ws_1", tokenHash: "a".repeat(64) };
const ok = (data: unknown) => ({ data, error: null });

interface Call {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

function fakeConvex(respond: (call: Call) => unknown) {
  const calls: Call[] = [];
  const subscriptions: {
    name: string;
    args: Record<string, unknown>;
    next: (v: unknown) => void;
  }[] = [];
  const run = async (ref: never, args: Record<string, unknown>) => {
    const call = { name: getFunctionName(ref), args };
    calls.push(call);
    return respond(call);
  };
  const convex: ConvexLike = {
    query: run,
    mutation: run,
    watch(ref, args, next) {
      subscriptions.push({ name: getFunctionName(ref), args, next });
      return () => undefined;
    },
  };
  return { convex, calls, subscriptions };
}

describe("IActionPort over Convex", () => {
  it("lists the catalog and drops a row that fails the domain schema", async () => {
    const good = await makeAction();
    const bad = { ...good, id: "act_bad", executable: "bun; rm -rf /" };
    const { convex, calls } = fakeConvex(() => ok([good, bad]));
    const result = await createWebControlPlane(convex).listActions(auth, {
      targetDeviceId: "dev_host",
    });
    expect(result.data?.map((action) => action.id)).toEqual(["act_1"]);
    expect(calls[0]).toEqual({
      name: "actions:list",
      args: { ...auth, targetDeviceId: "dev_host" },
    });
  });

  it("sends a signed run verbatim with only the token hash as credential", async () => {
    const { convex, calls } = fakeConvex(() =>
      ok({ id: "row_1", runId: "run_aaaaaaaaaaaaaaaa", status: "queued" }),
    );
    const { id: _id, status: _status, ...request } = makeRun();
    const result = await createWebControlPlane(convex).triggerRun(auth, request);
    expect(result.data).toEqual({ id: "row_1", runId: "run_aaaaaaaaaaaaaaaa", status: "queued" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe("actionRuns:trigger");
    expect(calls[0]!.args).toEqual({ ...request, tokenHash: auth.tokenHash });
  });

  it("proposes a remote edit without undefined fields", async () => {
    const action = await makeAction();
    const { convex, calls } = fakeConvex(() =>
      ok({ ...action, approvalStatus: "pending_approval" }),
    );
    const {
      id: _id,
      workspaceId: _w,
      targetDeviceId: _t,
      approvalStatus: _a,
      versionHash,
      ...rest
    } = action;
    const definition = { ...rest, description: undefined };
    const result = await createWebControlPlane(convex).proposeRemoteEdit(auth, {
      actionId: action.id,
      targetDeviceId: action.targetDeviceId,
      definition: definition as never,
      versionHash,
      proposerSignature: undefined,
      proposedAt: 5,
    });
    expect(result.data?.approvalStatus).toBe("pending_approval");
    const args = calls[0]!.args;
    expect(calls[0]!.name).toBe("actions:proposeRemoteEdit");
    expect(args).not.toHaveProperty("proposerSignature");
    expect(args.definition).not.toHaveProperty("description");
    expect(args).toMatchObject({
      ...auth,
      actionId: "act_1",
      targetDeviceId: "dev_host",
      proposedAt: 5,
    });
  });

  it("pages recent runs and drops a malformed row", async () => {
    const { convex, calls } = fakeConvex(() =>
      ok({ runs: [makeRun(), { id: "broken" }], nextCursor: "c1" }),
    );
    const result = await createWebControlPlane(convex).listRuns(auth, { limit: 20 });
    expect(result.data?.runs.map((run) => run.id)).toEqual(["row_1"]);
    expect(result.data?.nextCursor).toBe("c1");
    expect(calls[0]).toEqual({ name: "actionRuns:listRecent", args: { ...auth, limit: 20 } });
  });

  it("surfaces a control-plane refusal as an error", async () => {
    const { convex } = fakeConvex(() => ({
      data: null,
      error: { code: "UNAUTHORIZED", message: "Only owners." },
    }));
    const { id: _id, status: _s, ...request } = makeRun();
    const result = await createWebControlPlane(convex).triggerRun(auth, request);
    expect(result.error).toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("subscribes to the catalog and to recent runs", () => {
    const { convex, subscriptions } = fakeConvex(() => ok(null));
    const plane = createWebControlPlane(convex);
    const seen: unknown[] = [];
    plane.watchActions(auth, () => undefined);
    plane.watchRecentRuns(auth, { limit: 50 }, (r) => seen.push(r));
    expect(subscriptions.map((s) => s.name)).toEqual(["actions:list", "actionRuns:listRecent"]);
    expect(subscriptions[1]!.args).toEqual({ ...auth, limit: 50 });
    subscriptions[1]!.next(ok({ runs: [makeRun()] }));
    expect(seen[0]).toMatchObject({ data: { runs: [{ id: "row_1" }] }, error: null });
  });
});
