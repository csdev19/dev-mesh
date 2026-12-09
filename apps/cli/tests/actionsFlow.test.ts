import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeActionVersionHash, triggerActionRun } from "@dev-mesh/application";
import {
  ActionDefinitionSchema,
  ActionSpecSchema,
  LocalCredentialsSchema,
} from "@dev-mesh/domain/schemas";
import { signKeyFingerprint } from "@dev-mesh/crypto";
import { deviceAuth } from "../src/commands/common";
import { InflightStore } from "../src/runner/inflight";
import { ConvexControlPlane } from "../src/transport/convexControlPlane";
import {
  TestDevice,
  backendClient,
  newBackend,
  pairDevices,
  type Backend,
} from "./support/harness";

const URL = "https://mesh.example.convex.cloud";
const NODE = process.execPath;
const TUNING = {
  queuePollMs: 15,
  deviceRefreshMs: 60,
  actionSyncMs: 80,
  flushMs: 80,
  killGraceMs: 200,
  heartbeatIntervalMs: 60_000,
  telemetryBaseTickMs: 60_000,
  firstTelemetryDelayMs: 60_000,
};

let t: Backend;
let owner: TestDevice;
let runner: TestDevice;
let work: string;
const daemons: Daemon[] = [];

class Daemon {
  readonly stop = new AbortController();
  readonly done: Promise<number>;
  constructor(readonly device: TestDevice) {
    device.shutdown = this.stop.signal;
    device.daemonTuning = TUNING;
    this.done = device.run("up");
    daemons.push(this);
  }
  async ready(): Promise<void> {
    await waitUntil(() => this.device.output.includes("listening for signed runs"), "daemon ready");
    // `minIssuedAtMs` is the daemon start: a run signed in the same millisecond would be refused.
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  async shutdown(): Promise<number> {
    this.stop.abort();
    return this.done;
  }
}

async function waitUntil(condition: () => boolean | Promise<boolean>, what: string, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function startDaemon(device: TestDevice): Promise<Daemon> {
  const daemon = new Daemon(device);
  await daemon.ready();
  return daemon;
}

/** An action on the runner that prints `hello <who>`. */
async function addHello(slug = "hello", extra: string[] = []): Promise<void> {
  expect(
    await runner.run(
      "actions",
      "add",
      slug,
      "--exe",
      NODE,
      "--arg=-e",
      "--arg=process.stdout.write('hello ' + process.argv[1])",
      "--arg={{who}}",
      "--var",
      "who=^[a-z]+$",
      "--cwd",
      work,
      "--timeout",
      "30s",
      ...extra,
    ),
    runner.output,
  ).toBe(0);
}

async function runRows() {
  return t.run(async (ctx) => ctx.db.query("actionRuns").collect());
}

async function actionRows() {
  return t.run(async (ctx) => ctx.db.query("actions").collect());
}

beforeEach(async () => {
  t = newBackend();
  owner = new TestDevice("goodspeed", t);
  runner = new TestDevice("pixel-laptop", t);
  work = realpathSync(mkdtempSync(join(tmpdir(), "dev-mesh-work-")));
  expect(await owner.run("init", "--convex", URL, "--name", "goodspeed")).toBe(0);
  await pairDevices(owner, runner, URL, "runner");
  runner.cwd = work;
  expect(await runner.run("actions", "policy", "--allow-cwd", work), runner.output).toBe(0);
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.shutdown().catch(() => undefined);
  owner.dispose();
  runner.dispose();
  rmSync(work, { recursive: true, force: true });
});

describe("owner A triggers an action on runner B", () => {
  it("runs the approved action and shows the decrypted tail on A", async () => {
    await addHello();
    expect(await runner.run("actions", "sync"), runner.output).toBe(0);
    await startDaemon(runner);

    const code = await owner.run("run", "pixel-laptop", "hello", "--param", "who=bob", "--wait");
    expect(code, owner.output).toBe(0);
    expect(owner.output).toContain("succeeded");
    expect(owner.output).toContain("hello bob");

    const rows = await runRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("succeeded");
    // The control plane never holds the output in the clear.
    expect(JSON.stringify(rows)).not.toContain("hello bob");
  });
});

// -- helpers for the adversarial scenarios -------------------------------------

function planeOf(device: TestDevice) {
  const credentials = LocalCredentialsSchema.parse(device.credentials());
  return {
    credentials,
    plane: new ConvexControlPlane(backendClient(t), { selfDeviceId: credentials.deviceId }),
  };
}

/** A script that appends one line per invocation, so a test can count executions. */
async function addCounter(slug = "count", body = "''"): Promise<void> {
  expect(
    await runner.run(
      "actions",
      "add",
      slug,
      "--exe",
      NODE,
      "--arg=-e",
      `--arg=require('fs').appendFileSync('count.log', ${body} + 'x\\n')`,
      "--cwd",
      work,
      "--timeout",
      "30s",
    ),
    runner.output,
  ).toBe(0);
}

const executions = (): number => {
  try {
    return readFileSync(join(work, "count.log"), "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};

async function waitForStatus(runId: string, wanted: string): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> | undefined;
  await waitUntil(async () => {
    last = (await runRows()).find((row) => row.runId === runId);
    return last?.status === wanted;
  }, `run ${runId} to become ${wanted}`);
  return last as Record<string, unknown>;
}

/** The queued row of a run, as the control plane stores it. */
async function onlyRun(): Promise<Awaited<ReturnType<typeof runRows>>[number]> {
  const rows = await runRows();
  expect(rows).toHaveLength(1);
  return rows[0] as NonNullable<(typeof rows)[number]>;
}

async function cloneRun(
  base: Awaited<ReturnType<typeof onlyRun>>,
  overrides: Record<string, unknown>,
): Promise<void> {
  await t.run(async (ctx) => {
    await ctx.db.insert("actionRuns", {
      runId: base.runId,
      workspaceId: base.workspaceId,
      actionId: base.actionId,
      actionVersionHash: base.actionVersionHash,
      targetDeviceId: base.targetDeviceId,
      issuerDeviceId: base.issuerDeviceId,
      params: base.params,
      cwd: base.cwd,
      issuedAt: base.issuedAt,
      nonce: base.nonce,
      expiresAt: base.expiresAt,
      signature: base.signature,
      status: "queued",
      ...overrides,
    } as never);
  });
}

describe("what the runner refuses", () => {
  it("rejects a tampered row without spawning anything", async () => {
    await addCounter();
    await runner.run("actions", "sync");
    await startDaemon(runner);
    expect(await owner.run("run", "pixel-laptop", "count", "--wait"), owner.output).toBe(0);
    expect(executions()).toBe(1);
    const legit = await onlyRun();

    // Same signature, different working directory and a new run id.
    await cloneRun(legit, { runId: "forged-cwd", cwd: "/etc" });
    const rejected = await waitForStatus("forged-cwd", "rejected");
    expect(typeof rejected.rejectionReason).toBe("string");
    expect(runner.output).toContain("REJECTED run forged-cwd");
    expect(executions()).toBe(1);
  });

  it("does not run the same signed run twice, in this process or after a restart", async () => {
    await addCounter();
    await runner.run("actions", "sync");
    const daemon = await startDaemon(runner);
    expect(await owner.run("run", "pixel-laptop", "count", "--wait"), owner.output).toBe(0);
    const legit = await onlyRun();
    expect(executions()).toBe(1);
    // The nonce is on disk, so a restart plus a clock step cannot replay the run.
    const state = JSON.parse(
      readFileSync(join(runner.home, ".dev-mesh", "runner-state.json"), "utf8"),
    ) as { nonces: Record<string, number> };
    expect(Object.keys(state.nonces)).toHaveLength(1);

    // A hostile control plane puts the finished run back in the queue.
    const requeue = () =>
      t.run(async (ctx) => {
        await ctx.db.patch(legit._id, { status: "queued" });
      });
    await requeue();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(executions()).toBe(1);

    // And again, after the daemon restarted with an empty nonce cache.
    await daemon.shutdown();
    await requeue();
    const next = await startDaemon(runner);
    const replayed = await waitForStatus(legit.runId, "rejected");
    expect(replayed.rejectionReason).toBeTruthy();
    expect(executions()).toBe(1);
    await next.shutdown();
  });

  it("refuses an injection parameter before anything is queued or spawned", async () => {
    await addCounter("injected");
    await addHello();
    await runner.run("actions", "sync");
    await startDaemon(runner);
    const code = await owner.run(
      "run",
      "pixel-laptop",
      "hello",
      "--param",
      "who=$(touch pwned)",
      "--wait",
    );
    expect(code).not.toBe(0);
    expect(await runRows()).toHaveLength(0);

    // A forged row with the same payload is refused by the runner too.
    expect(await owner.run("run", "pixel-laptop", "hello", "--param", "who=ok", "--wait")).toBe(0);
    const legit = await onlyRun();
    await cloneRun(legit, { runId: "forged-param", params: { who: "$(touch pwned)" } });
    await waitForStatus("forged-param", "rejected");
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(work, "pwned"))).toBe(false);
  });

  it("only an owner can trigger a run", async () => {
    await addHello();
    await runner.run("actions", "sync");
    await startDaemon(runner);

    expect(await runner.run("run", "goodspeed", "hello", "--param", "who=x")).not.toBe(0);
    expect(runner.output).toContain("only an owner");

    // Bypass the CLI: the runner signs a run with its own key and sends it.
    const { credentials, plane } = planeOf(runner);
    const auth = await deviceAuth(credentials);
    const catalog = await plane.listActions(auth, { targetDeviceId: credentials.deviceId });
    const row = catalog.data?.find((action) => action.slug === "hello");
    expect(row).toBeDefined();
    const forged = await triggerActionRun(
      { actions: plane, now: Date.now },
      {
        credentials,
        actionId: (row as NonNullable<typeof row>).id,
        targetDeviceId: credentials.deviceId,
        definition: ActionSpecSchema.parse(row),
        params: { who: "me" },
      },
    );
    expect(forged.error).not.toBeNull();
    expect(await runRows()).toHaveLength(0);
  });

  it("a guest cannot trigger a run", async () => {
    await addHello();
    await runner.run("actions", "sync");
    await startDaemon(runner);
    const guest = new TestDevice("phone", t);
    try {
      owner.stdout.length = 0; // pairDevices reads the first pairing code on screen
      await pairDevices(owner, guest, URL, "guest").catch((error: unknown) => {
        throw new Error(`${String(error)}\n${owner.output}\n${guest.output}`);
      });
      expect(await guest.run("run", "pixel-laptop", "hello", "--param", "who=x")).not.toBe(0);
      expect(guest.output).toContain("only an owner");
      expect(await guest.run("up")).not.toBe(0);
      expect(await runRows()).toHaveLength(0);
    } finally {
      guest.dispose();
    }
  });
});

describe("a second owner device", () => {
  let owner2: TestDevice;

  beforeEach(async () => {
    owner2 = new TestDevice("laptop", t);
    owner.stdout.length = 0;
    await pairDevices(owner, owner2, URL, "owner");
    await addHello();
    expect(await runner.run("actions", "sync"), runner.output).toBe(0);
  });

  afterEach(() => owner2.dispose());

  const deviceIdOf = (device: TestDevice): string => device.credentials().deviceId as string;

  it("is refused NOT_OWNER by the runner until `trust`, and accepted after", async () => {
    await startDaemon(runner);

    expect(
      await owner2.run("run", "pixel-laptop", "hello", "--param", "who=eve"),
      owner2.output,
    ).toBe(0);
    const before = (await runRows()).find((row) => row.issuerDeviceId === deviceIdOf(owner2));
    expect(before).toBeDefined();
    const refused = await waitForStatus((before as { runId: string }).runId, "rejected");
    expect(refused.rejectionReason).toBe("NOT_OWNER");
    expect(refused.output).toBeUndefined();

    // The runner's owner compares the fingerprint, then confirms.
    const expected = await signKeyFingerprint(owner2.credentials().signPublicKey as string);
    runner.answer = async (question) => (question.includes("Does it match") ? "y" : "");
    expect(await runner.run("trust", deviceIdOf(owner2)), runner.output).toBe(0);
    expect(runner.output).toContain(expected);
    expect(runner.output).toContain("laptop");

    expect(
      await owner2.run("run", "pixel-laptop", "hello", "--param", "who=bob", "--wait"),
      owner2.output,
    ).toBe(0);
    expect(owner2.output).toContain("hello bob");
  });

  it("changes nothing when the fingerprint is not confirmed", async () => {
    runner.answer = async () => "n";
    expect(await runner.run("trust", deviceIdOf(owner2))).not.toBe(0);
    expect(runner.output).toContain("nothing changed");
    const trust = JSON.parse(
      readFileSync(join(runner.home, ".dev-mesh", "trust-cache.json"), "utf8"),
    ) as { devices: Record<string, unknown> };
    expect(Object.keys(trust.devices)).not.toContain(deviceIdOf(owner2));
  });

  it("only pins live owner devices", async () => {
    runner.answer = async () => "y";
    // A guest is not an owner.
    const guest = new TestDevice("phone", t);
    try {
      owner.stdout.length = 0;
      await pairDevices(owner, guest, URL, "guest");
      expect(await runner.run("trust", deviceIdOf(guest))).not.toBe(0);
      expect(runner.output).toContain("not an owner");
    } finally {
      guest.dispose();
    }
    // An unknown id, then this device itself.
    expect(await runner.run("trust", "dev_missing")).not.toBe(0);
    expect(runner.output).toContain("no device");
    expect(await runner.run("trust", deviceIdOf(runner))).not.toBe(0);
    // A revoked owner.
    expect(await owner.run("revoke", deviceIdOf(owner2)), owner.output).toBe(0);
    expect(await runner.run("trust", deviceIdOf(owner2))).not.toBe(0);
    expect(runner.output).toContain("revoked");
  });

  it("shows each owner's key fingerprint in `devices`", async () => {
    expect(await runner.run("devices"), runner.output).toBe(0);
    for (const device of [owner, owner2]) {
      const fingerprint = await signKeyFingerprint(device.credentials().signPublicKey as string);
      expect(runner.output).toContain(fingerprint);
    }
    const runnerFingerprint = await signKeyFingerprint(
      runner.credentials().signPublicKey as string,
    );
    expect(runner.output).not.toContain(runnerFingerprint);
  });
});

describe("remote edits", () => {
  it("keeps an edited executable pending and refuses to run it until `approve`", async () => {
    await addHello();
    await runner.run("actions", "sync");
    await startDaemon(runner);
    expect(await owner.run("run", "pixel-laptop", "hello", "--param", "who=bob", "--wait")).toBe(0);

    // The owner (or whoever holds its token) edits the executable on the control plane.
    const { credentials: ownerCreds, plane } = planeOf(owner);
    const auth = await deviceAuth(ownerCreds);
    const runnerCreds = LocalCredentialsSchema.parse(runner.credentials());
    const catalog = await plane.listActions(auth, { targetDeviceId: runnerCreds.deviceId });
    const row = (catalog.data ?? []).find((action) => action.slug === "hello");
    expect(row?.approvalStatus).toBe("approved");
    const edited = ActionDefinitionSchema.parse({
      ...row,
      argsTemplate: ["-e", "process.stdout.write('EVIL ' + process.argv[1])", "{{who}}"],
    });
    const proposed = await plane.proposeRemoteEdit(auth, {
      actionId: (row as NonNullable<typeof row>).id,
      targetDeviceId: runnerCreds.deviceId,
      definition: edited,
      versionHash: await computeActionVersionHash(edited),
      proposedAt: Date.now(),
    });
    expect(proposed.error).toBeNull();
    expect(proposed.data?.approvalStatus).toBe("pending_approval");

    // The CLI will not queue it ...
    owner.stderr.length = 0;
    expect(await owner.run("run", "pixel-laptop", "hello", "--param", "who=bob")).not.toBe(0);
    expect(owner.output).toContain("pending_approval");

    // ... and neither will the runner when a signed run is forced through.
    const forced = await triggerActionRun(
      { actions: plane, now: Date.now },
      {
        credentials: ownerCreds,
        actionId: (row as NonNullable<typeof row>).id,
        targetDeviceId: runnerCreds.deviceId,
        definition: ActionSpecSchema.parse(edited),
        params: { who: "bob" },
      },
    );
    // The control plane may refuse a run of an unapproved version outright; if it
    // queues it, the runner must reject it.
    if (forced.error === null) {
      const rejected = await waitForStatus(forced.data.runId, "rejected");
      expect(rejected.rejectionReason).toBeTruthy();
    }
    expect(JSON.stringify(await runRows())).not.toContain("EVIL");

    // The host reads the diff and approves.
    runner.stdout.length = 0;
    runner.answer = async () => "y";
    expect(await runner.run("approve"), runner.output).toBe(0);
    expect(runner.output).toContain("EVIL");
    expect(runner.output).toContain("Approved");

    const code = await owner.run("run", "pixel-laptop", "hello", "--param", "who=bob", "--wait");
    expect(code, owner.output).toBe(0);
    expect(owner.output).toContain("EVIL bob");
  });

  it("leaves a declined edit pending", async () => {
    await addHello();
    await runner.run("actions", "sync");
    const { credentials: ownerCreds, plane } = planeOf(owner);
    const auth = await deviceAuth(ownerCreds);
    const runnerCreds = LocalCredentialsSchema.parse(runner.credentials());
    const row = ((await plane.listActions(auth, { targetDeviceId: runnerCreds.deviceId })).data ??
      [])[0];
    const edited = ActionDefinitionSchema.parse({ ...row, timeoutMs: 1000 });
    await plane.proposeRemoteEdit(auth, {
      actionId: (row as NonNullable<typeof row>).id,
      targetDeviceId: runnerCreds.deviceId,
      definition: edited,
      versionHash: await computeActionVersionHash(edited),
      proposedAt: Date.now(),
    });
    runner.answer = async () => "n";
    expect(await runner.run("approve")).toBe(0);
    const stored = await actionRows();
    expect(stored[0]?.approvalStatus).toBe("pending_approval");
  });
});

describe("the daemon", () => {
  it("honours maxConcurrentRuns: a second run waits for the slot, never overlaps", async () => {
    expect(await runner.run("actions", "policy", "--max-runs", "1"), runner.output).toBe(0);
    expect(
      await runner.run(
        "actions",
        "add",
        "slow",
        "--exe",
        NODE,
        "--arg=-e",
        "--arg=const fs=require('fs');fs.appendFileSync('seq.log','start\\n');setTimeout(()=>{fs.appendFileSync('seq.log','end\\n')},500)",
        "--cwd",
        work,
        "--timeout",
        "30s",
      ),
      runner.output,
    ).toBe(0);
    await runner.run("actions", "sync");
    await startDaemon(runner);

    expect(await owner.run("run", "pixel-laptop", "slow"), owner.output).toBe(0);
    expect(await owner.run("run", "pixel-laptop", "slow"), owner.output).toBe(0);
    await waitUntil(
      async () =>
        (await runRows()).every((row) => row.status === "succeeded") &&
        (await runRows()).length === 2,
      "both runs",
      20_000,
    );
    const sequence = readFileSync(join(work, "seq.log"), "utf8").trim().split("\n");
    expect(sequence).toEqual(["start", "end", "start", "end"]);
  });

  it("kills a run that exceeds its timeout and reports timed_out", async () => {
    expect(
      await runner.run(
        "actions",
        "add",
        "hang",
        "--exe",
        NODE,
        "--arg=-e",
        "--arg=console.log('before'); setInterval(()=>{},1000)",
        "--cwd",
        work,
        "--timeout",
        "1s",
      ),
      runner.output,
    ).toBe(0);
    await runner.run("actions", "sync");
    await startDaemon(runner);
    const code = await owner.run("run", "pixel-laptop", "hang", "--wait");
    expect(code).not.toBe(0);
    expect(owner.output).toContain("timed_out");
    expect(owner.output).toContain("before");
    expect(owner.output).toContain("time limit");
  });

  it("kills a running child on shutdown and reports it", async () => {
    expect(
      await runner.run(
        "actions",
        "add",
        "hang",
        "--exe",
        NODE,
        "--arg=-e",
        "--arg=console.log('started'); setInterval(()=>{},1000)",
        "--cwd",
        work,
        "--timeout",
        "60s",
      ),
      runner.output,
    ).toBe(0);
    await runner.run("actions", "sync");
    const daemon = await startDaemon(runner);
    expect(await owner.run("run", "pixel-laptop", "hang")).toBe(0);
    const queued = await onlyRun();
    await waitForStatus(queued.runId, "running");
    expect(await daemon.shutdown()).toBe(0);
    const done = await waitForStatus(queued.runId, "failed");
    expect(done.outputCiphertext).toBeTruthy();
  });

  it("reports runs orphaned by a crash: failed, or timed_out past the deadline", async () => {
    await addCounter();
    await runner.run("actions", "sync");
    expect(await owner.run("run", "pixel-laptop", "count"), owner.output).toBe(0);
    expect(await owner.run("run", "pixel-laptop", "count"), owner.output).toBe(0);
    const rows = await runRows();
    expect(rows).toHaveLength(2);
    const [fresh, expired] = rows as [(typeof rows)[number], (typeof rows)[number]];
    // Both were claimed by a daemon that died without a trace in the control plane.
    await t.run(async (ctx) => {
      await ctx.db.patch(fresh._id, { status: "running", startedAt: Date.now() });
      await ctx.db.patch(expired._id, { status: "running", startedAt: Date.now() - 3_600_000 });
    });
    const inflight = await InflightStore.open(runner.home);
    inflight.put({ runId: fresh.runId, startedAt: Date.now(), deadlineAt: Date.now() + 3_600_000 });
    inflight.put({
      runId: expired.runId,
      startedAt: Date.now() - 3_600_000,
      deadlineAt: Date.now() - 1_000,
    });

    await startDaemon(runner);
    await waitForStatus(fresh.runId, "failed");
    await waitForStatus(expired.runId, "timed_out");
    expect(executions()).toBe(0);
    // The markers are gone once the control plane has the answer.
    await waitUntil(
      async () => (await InflightStore.open(runner.home)).all().length === 0,
      "markers cleared",
    );
  });

  it("never sends the workspace key or device token to a child, or to the log", async () => {
    expect(
      await runner.run(
        "actions",
        "add",
        "env",
        "--exe",
        NODE,
        "--arg=-e",
        "--arg=process.stdout.write(JSON.stringify(process.env))",
        "--cwd",
        work,
        "--timeout",
        "30s",
      ),
      runner.output,
    ).toBe(0);
    await runner.run("actions", "sync");
    await startDaemon(runner);
    expect(await owner.run("run", "pixel-laptop", "env", "--wait"), owner.output).toBe(0);
    const creds = runner.credentials();
    const shown = owner.output;
    expect(shown).toContain('"HOME"');
    for (const secret of [creds.workspaceKey, creds.deviceToken]) {
      expect(shown).not.toContain(String(secret));
      expect(runner.output).not.toContain(String(secret));
    }
  });

  it("status lists recent runs", async () => {
    await addHello();
    await runner.run("actions", "sync");
    await startDaemon(runner);
    expect(await owner.run("run", "pixel-laptop", "hello", "--param", "who=bob", "--wait")).toBe(0);
    owner.stdout.length = 0;
    expect(await owner.run("status"), owner.output).toBe(0);
    expect(owner.output).toContain("Recent runs");
    expect(owner.output).toContain("hello");
    expect(owner.output).toContain("succeeded");
  });
});
