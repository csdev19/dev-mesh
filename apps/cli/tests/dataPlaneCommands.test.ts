import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deviceAuth } from "../src/commands/common";
import { TAILNET_WARNING } from "../src/commands/expose";
import type { DataPlaneRuntime } from "../src/dataPlane/runtime";
import type { CommandRunner } from "../src/platform/process";
import { ConvexControlPlane } from "../src/transport/convexControlPlane";
import {
  TestDevice,
  backendClient,
  newBackend,
  pairDevices,
  type Backend,
} from "./support/harness";

const URL = "https://mesh.example.convex.cloud";
const DNS = "box.tail1234.ts.net";
const STATUS = JSON.stringify({
  BackendState: "Running",
  Self: { DNSName: `${DNS}.` },
  CertDomains: [DNS],
});

interface World {
  tailscale: string[][];
  tmux: string[][];
  listening: Set<number>;
  httpsEnabled: boolean;
  tmuxSessions: string[];
  serveFails: boolean;
  /** What `tailscale serve status --json` answers. */
  serveStatus: string;
}

function fakeRuntime(world: World): Partial<DataPlaneRuntime> {
  const run: CommandRunner = async (command, args) => {
    if (command === "tailscale") {
      world.tailscale.push([...args]);
      if (args[0] === "status") {
        return {
          ok: true,
          stdout: world.httpsEnabled
            ? STATUS
            : JSON.stringify({ ...JSON.parse(STATUS), CertDomains: [] }),
        };
      }
      if (args[0] === "serve" && args[1] === "status")
        return { ok: true, stdout: world.serveStatus };
      if (args[0] === "serve" && args.at(-1) !== "off" && world.serveFails) {
        return { ok: false, missing: false, stdout: "", code: 1, stderr: "boom" };
      }
      return { ok: true, stdout: "" };
    }
    if (command === "tmux") {
      world.tmux.push([...args]);
      const token = (args[2] as string).split(" ")[0] as string;
      return {
        ok: true,
        stdout: world.tmuxSessions.map((n) => `${token} 2 0 ${n} ${token}`).join("\n") + "\n",
      };
    }
    return { ok: false, missing: true, stdout: "", code: 127 };
  };
  return {
    run,
    probePort: async (port) => (world.listening.has(port) ? "127.0.0.1" : null),
    startServer: () => ({ port: 47821, stop: () => undefined }),
    tuning: { pollMs: 20, pushMs: 60, exposeRefreshMs: 40, exposeWatchMs: 10 },
  };
}

let t: Backend;
let owner: TestDevice;
let runner: TestDevice;
let world: World;
let work: string;
const running: { stop: AbortController; done: Promise<number> }[] = [];

async function waitUntil(condition: () => boolean | Promise<boolean>, what: string, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Another terminal on the same machine: same $HOME and credentials, its own output. */
function machineOf(device: TestDevice): TestDevice {
  return Object.assign(Object.create(Object.getPrototypeOf(device)), device, {
    stdout: [],
    stderr: [],
  }) as TestDevice;
}

function background(device: TestDevice, ...argv: string[]) {
  const stop = new AbortController();
  device.shutdown = stop.signal;
  const entry = { stop, done: device.run(...argv) };
  running.push(entry);
  return entry;
}

async function previewRows() {
  return t.run(async (ctx) => ctx.db.query("previews").collect());
}
async function sessionRows() {
  return t.run(async (ctx) => ctx.db.query("sessions").collect());
}
const offCalls = () => world.tailscale.filter((args) => args.at(-1) === "off");
const serveCalls = () =>
  world.tailscale.filter(
    (args) => args[0] === "serve" && args[1] !== "status" && args.at(-1) !== "off",
  );

beforeEach(async () => {
  t = newBackend();
  owner = new TestDevice("goodspeed", t);
  runner = new TestDevice("pixel-laptop", t);
  work = mkdtempSync(join(tmpdir(), "dev-mesh-dp-"));
  world = {
    tailscale: [],
    tmux: [],
    listening: new Set([3000, 5173]),
    httpsEnabled: true,
    tmuxSessions: ["dev-main", "private"],
    serveFails: false,
    serveStatus: "{}",
  };
  runner.dataPlane = fakeRuntime(world);
  owner.dataPlane = fakeRuntime(world);
  expect(await owner.run("init", "--convex", URL, "--name", "goodspeed")).toBe(0);
  await pairDevices(owner, runner, URL, "runner");
});

afterEach(async () => {
  for (const entry of running.splice(0)) {
    entry.stop.abort();
    await entry.done.catch(() => undefined);
  }
  owner.dispose();
  runner.dispose();
  rmSync(work, { recursive: true, force: true });
});

describe("dev-mesh expose", () => {
  it("refuses bad ports and unsafe labels before touching anything", async () => {
    for (const port of ["0", "70000", "abc", "30.5", "-1"]) {
      expect(await runner.run("expose", port), port).toBe(2);
    }
    expect(await runner.run("expose"), "no port").toBe(2);
    expect(await runner.run("expose", "3000", "--label", "evil\u001b[31mred")).toBe(2);
    expect(await runner.run("expose", "3000", "--tag", "")).toBe(2);
    expect(await runner.run("expose", "3000", "--path", "/a b")).toBe(2);
    expect(await runner.run("expose", "3000", "--path", "/mesh-pty")).toBe(2);
    expect(world.tailscale).toEqual([]);
    expect(await previewRows()).toEqual([]);
  });

  it("refuses a privileged port unless --allow-privileged is given", async () => {
    world.listening.add(80);
    expect(await runner.run("expose", "80")).toBe(2);
    expect(runner.stderr.join("\n")).toContain("--allow-privileged");
    expect(world.tailscale).toEqual([]);
    const entry = background(runner, "expose", "80", "--allow-privileged");
    await waitUntil(() => runner.output.includes("Exposed"), "exposed");
    entry.stop.abort();
    expect(await entry.done).toBe(0);
  });

  it("refuses a port nothing listens on, and registers nothing", async () => {
    expect(await runner.run("expose", "4000")).toBe(1);
    expect(runner.stderr.join("\n")).toContain("nothing is listening");
    expect(serveCalls()).toEqual([]);
    expect(await previewRows()).toEqual([]);
  });

  it("does not serve or register when the tailnet has no HTTPS certificates", async () => {
    world.httpsEnabled = false;
    expect(await runner.run("expose", "3000")).toBe(1);
    expect(runner.stderr.join("\n")).toContain("HTTPS");
    expect(serveCalls()).toEqual([]);
    expect(await previewRows()).toEqual([]);
  });

  it("does not register when tailscale serve fails", async () => {
    world.serveFails = true;
    expect(await runner.run("expose", "3000")).toBe(1);
    expect(await previewRows()).toEqual([]);
  });

  it("refuses to run on a guest device", async () => {
    const guest = new TestDevice("phone", t);
    guest.dataPlane = fakeRuntime(world);
    try {
      owner.stdout.length = 0; // pairDevices reads the first pairing code on screen
      await pairDevices(owner, guest, URL, "guest");
      expect(await guest.run("expose", "3000")).toBe(1);
      expect(guest.stderr.join("\n")).toContain("guest");
      expect(serveCalls()).toEqual([]);
    } finally {
      guest.dispose();
    }
  });

  it("serves at the root of an HTTPS port, registers the URL, warns, and cleans up on Ctrl-C", async () => {
    const entry = background(runner, "expose", "3000", "--label", "My app", "--tag", "web");
    await waitUntil(() => runner.output.includes("Exposed"), "exposed");

    expect(serveCalls()).toEqual([
      ["serve", "--yes", "--bg", "--https=443", "http://127.0.0.1:3000"],
    ]);
    expect(runner.stdout.join("\n")).toContain(`https://${DNS}/`);
    expect(runner.stdout).toContain(TAILNET_WARNING);
    expect(TAILNET_WARNING).toContain("tailnet");

    const rows = await previewRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      localPort: 3000,
      label: "My app",
      projectTag: "web",
      transport: "tailscale_serve",
      httpsUrl: `https://${DNS}/`,
      active: true,
    });
    const state = join(runner.home, ".dev-mesh", "exposed.json");
    expect(statSync(state).mode & 0o777).toBe(0o600);

    // Another device sees it in the directory.
    expect(await owner.run("sessions")).toBe(0);
    expect(owner.stdout.join("\n")).toContain(`https://${DNS}/`);
    expect(owner.stdout.join("\n")).toContain("pixel-laptop");

    entry.stop.abort();
    expect(await entry.done, runner.output).toBe(0);
    expect(offCalls()).toEqual([["serve", "--yes", "--https=443", "off"]]);
    expect((await previewRows())[0]?.active).toBe(false);
    expect(JSON.parse(readFileSync(state, "utf8")).exposures).toEqual({});
  });

  it("gives the next preview its own HTTPS port, and refuses the same port twice", async () => {
    background(runner, "expose", "3000");
    await waitUntil(() => runner.output.includes("Exposed"), "first");
    // The same machine (same $HOME, so the same state file) runs a second `expose`.
    const sameMachine = machineOf(runner);
    const entry = background(sameMachine, "expose", "5173");
    await waitUntil(() => sameMachine.output.includes("Exposed"), "second");
    expect(serveCalls().map((args) => args[3])).toEqual(["--https=443", "--https=8443"]);
    expect(sameMachine.stdout.join("\n")).toContain(`https://${DNS}:8443/`);

    // Port 3000 is held by a live process (this one): refused.
    const again = machineOf(runner);
    const stateFile = join(runner.home, ".dev-mesh", "exposed.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    state.exposures["3000"].pid = 1; // init: always alive
    delete state.exposures["3000"].pidStamp; // a stamp of another process would make it stale
    writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
    expect(await again.run("expose", "3000")).toBe(1);
    expect(again.stderr.join("\n")).toContain("already exposed");
    entry.stop.abort();
  });

  it("refuses to replace a tailscale serve handler that Dev Mesh did not create", async () => {
    world.serveStatus = JSON.stringify({
      Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } } } },
    });
    expect(await runner.run("expose", "3000")).toBe(1);
    expect(runner.stderr.join("\n")).toContain("did not start");
    expect(serveCalls()).toEqual([]);
    expect(await previewRows()).toEqual([]);
  });

  it("refuses when `tailscale serve status` cannot be read", async () => {
    world.serveStatus = "not json";
    expect(await runner.run("expose", "3000")).toBe(1);
    expect(runner.stderr.join("\n")).toContain("not safe to mount");
    expect(serveCalls()).toEqual([]);
  });

  it("takes over a mount that exposed.json records for the same port (crashed expose)", async () => {
    const stateFile = join(runner.home, ".dev-mesh", "exposed.json");
    mkdirSync(join(runner.home, ".dev-mesh"), { recursive: true });
    writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        exposures: {
          "3000": {
            port: 3000,
            host: "127.0.0.1",
            httpsPort: 443,
            path: "/",
            label: "old",
            url: `https://${DNS}/`,
            pid: 2_000_000_000, // not alive
            startedAt: 1,
          },
        },
      }),
      { mode: 0o600 },
    );
    world.serveStatus = JSON.stringify({
      Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
    });
    const entry = background(runner, "expose", "3000");
    await waitUntil(() => runner.output.includes("Exposed"), "exposed");
    expect(serveCalls()).toHaveLength(1);
    entry.stop.abort();
  });

  it("can mount under a path of port 443 with --path", async () => {
    const entry = background(runner, "expose", "3000", "--path", "/app");
    await waitUntil(() => runner.output.includes("Exposed"), "exposed");
    expect(serveCalls()[0]).toEqual([
      "serve",
      "--yes",
      "--bg",
      "--https=443",
      "--set-path=/app",
      "http://127.0.0.1:3000",
    ]);
    expect((await previewRows())[0]?.httpsUrl).toBe(`https://${DNS}/app/`);
    entry.stop.abort();
    await entry.done;
  });
});

describe("dev-mesh unexpose", () => {
  it("stops a running expose and removes the mount and the preview", async () => {
    const entry = background(runner, "expose", "3000");
    await waitUntil(() => runner.output.includes("Exposed"), "exposed");
    expect(await runner.run("unexpose", "3000"), runner.output).toBe(0);
    expect(await entry.done).toBe(0);
    expect(offCalls().length).toBeGreaterThanOrEqual(1);
    expect((await previewRows())[0]?.active).toBe(false);
    const state = JSON.parse(readFileSync(join(runner.home, ".dev-mesh", "exposed.json"), "utf8"));
    expect(state.exposures).toEqual({});
  });

  it("cleans up what a crashed expose left behind", async () => {
    const entry = background(runner, "expose", "3000");
    await waitUntil(() => runner.output.includes("Exposed"), "exposed");
    // Simulate a crash: the record says a dead process owns it.
    const stateFile = join(runner.home, ".dev-mesh", "exposed.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    state.exposures["3000"].pid = 2_000_000_000;
    writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
    await entry.done; // the live process notices it is no longer the owner and cleans its own mount
    world.tailscale.length = 0;
    expect(await runner.run("unexpose", "3000")).toBe(0);
    expect(offCalls()).toHaveLength(1);
  });

  it("reports an unknown port, and --all with nothing exposed", async () => {
    expect(await runner.run("unexpose", "3000")).toBe(1);
    expect(await runner.run("unexpose", "--all")).toBe(0);
    expect(runner.stdout.join("\n")).toContain("Nothing is exposed");
    expect(await runner.run("unexpose")).toBe(2);
    expect(await runner.run("unexpose", "1", "--all")).toBe(2);
  });

  it("--all removes every exposure", async () => {
    background(runner, "expose", "3000");
    await waitUntil(() => runner.output.includes("Exposed"), "first");
    expect(await runner.run("unexpose", "--all")).toBe(0);
    expect((await previewRows()).every((row) => !row.active)).toBe(true);
  });
});

describe("dev-mesh sessions", () => {
  it("shows local tmux sessions and what the policy allows, never raw names with controls", async () => {
    world.tmuxSessions = ["dev-main", "private"];
    runner.dataPlane = fakeRuntime(world);
    const policyPath = join(runner.home, ".dev-mesh", "policy.json");
    writeFileSync(
      policyPath,
      JSON.stringify({ dataPlane: { enabled: true, allowPty: true, allowedSessions: ["dev-*"] } }),
      { mode: 0o600 },
    );
    expect(await runner.run("sessions", "--local")).toBe(0);
    const out = runner.stdout.join("\n");
    expect(out).toMatch(/dev-main.*allowed from the web/);
    expect(out).toMatch(/private.*not allowed/);
  });

  it("says the data plane is off by default", async () => {
    expect(await runner.run("sessions", "--local")).toBe(0);
    expect(runner.stdout.join("\n")).toContain("data plane is off");
  });

  it("lists an empty directory", async () => {
    expect(await owner.run("sessions")).toBe(0);
    expect(owner.stdout.join("\n")).toContain("No tmux sessions");
    expect(owner.stdout.join("\n")).toContain("No previews");
  });

  it("neutralises control characters a hostile control plane puts in a name", async () => {
    background(runner, "expose", "3000");
    await waitUntil(() => runner.output.includes("Exposed"), "exposed");
    owner.tap = (result) =>
      Array.isArray(result)
        ? result.map((row) =>
            typeof row === "object" && row !== null && "label" in row
              ? { ...row, label: "pwn\u001b]0;title\u0007ed" }
              : row,
          )
        : result;
    expect(await owner.run("sessions")).toBe(0);
    expect(owner.output).not.toContain("\u001b");
    expect(owner.output).not.toContain("\u0007");
  });
});

describe("dev-mesh up with the data plane", () => {
  async function enable(): Promise<void> {
    expect(await runner.run("actions", "policy", "--allow-cwd", work), runner.output).toBe(0);
    const policyPath = join(runner.home, ".dev-mesh", "policy.json");
    const raw = JSON.parse(readFileSync(policyPath, "utf8"));
    raw.dataPlane = { enabled: true, allowPty: true, allowedSessions: ["dev-*"] };
    writeFileSync(policyPath, JSON.stringify(raw), { mode: 0o600 });
  }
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

  it("advertises only allowed sessions to other devices and clears them on shutdown", async () => {
    await enable();
    runner.daemonTuning = TUNING;
    const entry = background(runner, "up");
    await waitUntil(async () => (await sessionRows()).length > 0, "sessions published");

    const rows = await sessionRows();
    expect(rows.map((r) => r.tmuxName)).toEqual(["dev-main"]);
    expect(rows[0]).toMatchObject({
      transport: "tailscale_serve",
      endpointUrl: `wss://${DNS}/mesh-pty`,
    });
    expect(serveCalls()).toContainEqual([
      "serve",
      "--yes",
      "--bg",
      "--https=443",
      "--set-path=/mesh-pty",
      "http://127.0.0.1:47821",
    ]);
    expect(await owner.run("sessions")).toBe(0);
    expect(owner.stdout.join("\n")).toMatch(/pixel-laptop\s+dev-main/);

    // A new allowed session shows up; a disallowed one never does.
    world.tmuxSessions = ["dev-main", "dev-two", "secret"];
    await waitUntil(async () => (await sessionRows()).length === 2, "second session");
    expect((await sessionRows()).map((r) => r.tmuxName).sort()).toEqual(["dev-main", "dev-two"]);

    entry.stop.abort();
    expect(await entry.done, runner.output).toBe(0);
    expect(await sessionRows()).toEqual([]);
    expect(offCalls()).toContainEqual([
      "serve",
      "--yes",
      "--https=443",
      "--set-path=/mesh-pty",
      "off",
    ]);
  });

  it("stays off by default: no tailscale call, no session row", async () => {
    expect(await runner.run("actions", "policy", "--allow-cwd", work)).toBe(0);
    runner.daemonTuning = TUNING;
    const entry = background(runner, "up");
    await waitUntil(() => runner.output.includes("listening for signed runs"), "ready");
    expect(runner.output).toContain("data plane: off");
    entry.stop.abort();
    await entry.done;
    expect(world.tailscale).toEqual([]);
    expect(await sessionRows()).toEqual([]);
  });

  it("never exposes a session when allowPty is false", async () => {
    await enable();
    const policyPath = join(runner.home, ".dev-mesh", "policy.json");
    const raw = JSON.parse(readFileSync(policyPath, "utf8"));
    raw.dataPlane.allowPty = false;
    writeFileSync(policyPath, JSON.stringify(raw), { mode: 0o600 });
    runner.daemonTuning = TUNING;
    const entry = background(runner, "up");
    await waitUntil(() => runner.output.includes("listening for signed runs"), "ready");
    entry.stop.abort();
    await entry.done;
    expect(world.tailscale).toEqual([]);
    expect(await sessionRows()).toEqual([]);
  });
});

describe("control plane adapter", () => {
  it("round-trips session and preview rows", async () => {
    const credentials = JSON.parse(
      readFileSync(join(owner.home, ".dev-mesh", "credentials.json"), "utf8"),
    );
    const plane = new ConvexControlPlane(backendClient(t), { selfDeviceId: credentials.deviceId });
    const auth = await deviceAuth(credentials);
    const pushed = await plane.replaceSessions(auth, [
      {
        tmuxName: "a",
        windows: 1,
        attachedClients: 0,
        transport: "tailscale_serve",
        endpointUrl: `wss://${DNS}/mesh-pty`,
      },
    ]);
    expect(pushed.error).toBeNull();
    const listed = await plane.listSessions(auth);
    expect(listed.data?.map((s) => s.tmuxName)).toEqual(["a"]);
    expect((await plane.clearSessions(auth)).error).toBeNull();
    expect((await plane.listSessions(auth)).data).toEqual([]);
  });
});
