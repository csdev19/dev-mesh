import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildChildEnv,
  resolveAllowedCwd,
  startExecution,
  TailBuffer,
  type ExecuteInput,
} from "../src/runner/executor";

const NODE = process.execPath;
let root: string;
let work: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "dev-mesh-exec-")));
  work = join(root, "work");
  mkdirSync(work);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function input(overrides: Partial<ExecuteInput> & Pick<ExecuteInput, "argv">): ExecuteInput {
  return {
    executable: NODE,
    cwd: work,
    timeoutMs: 20_000,
    allowedCwdPrefixes: [root],
    env: { PATH: process.env.PATH, HOME: "/home/runner", LANG: "C", TERM: "dumb" },
    killGraceMs: 200,
    drainMs: 200,
    ...overrides,
  };
}

async function run(overrides: Partial<ExecuteInput> & Pick<ExecuteInput, "argv">) {
  return startExecution(input(overrides)).result;
}

describe("buildChildEnv", () => {
  it("keeps only PATH, HOME, LANG and TERM", () => {
    const env = buildChildEnv({
      PATH: "/bin",
      HOME: "/h",
      LANG: "C",
      TERM: "xterm",
      AWS_SECRET_ACCESS_KEY: "nope",
      DEV_MESH_WORKSPACE_KEY: "nope",
      EMPTY: "",
    });
    expect(Object.keys(env).sort()).toEqual(["HOME", "LANG", "PATH", "TERM"]);
  });

  it("falls back to a default PATH", () => {
    expect(buildChildEnv({}).PATH).toBeTruthy();
  });
});

describe("TailBuffer", () => {
  it("keeps the last bytes and counts everything", () => {
    const tail = new TailBuffer(8);
    tail.push(Buffer.from("0123456789"));
    tail.push(Buffer.from("abcd"));
    expect(tail.text()).toBe("6789abcd".slice(-8));
    expect(tail.totalBytes).toBe(14);
  });

  it("never starts in the middle of a UTF-8 character", () => {
    const tail = new TailBuffer(5);
    tail.push(Buffer.from("aé€b", "utf8"));
    const text = tail.text();
    expect(text).not.toContain("�");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(5);
    expect(text.endsWith("b")).toBe(true);
  });
});

describe("startExecution", () => {
  it("passes shell metacharacters as literal argv", async () => {
    const hostile = ["$(touch pwned)", "; touch pwned", "`touch pwned`", "a && b | c > d", "*"];
    const outcome = await run({
      argv: ["-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", ...hostile],
    });
    expect(outcome.kind).toBe("exited");
    if (outcome.kind !== "exited") return;
    expect(outcome.status).toBe("succeeded");
    expect(JSON.parse(outcome.tail)).toEqual(hostile);
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(work, "pwned"))).toBe(false);
  });

  it("reports a failing exit code", async () => {
    const outcome = await run({ argv: ["-e", "process.exit(3)"] });
    expect(outcome).toMatchObject({ kind: "exited", status: "failed", exitCode: 3 });
  });

  it("keeps a 16 KB tail of a 5 MB stdout", async () => {
    const outcome = await run({
      argv: [
        "-e",
        "const chunk='x'.repeat(1023)+'\\n';for(let i=0;i<5200;i++)process.stdout.write(chunk);process.stdout.write('THE-END')",
      ],
    });
    expect(outcome.kind).toBe("exited");
    if (outcome.kind !== "exited") return;
    expect(outcome.totalBytes).toBeGreaterThan(5 * 1024 * 1024);
    expect(Buffer.byteLength(outcome.tail)).toBeLessThanOrEqual(16 * 1024);
    expect(Buffer.byteLength(outcome.tail)).toBeGreaterThan(15 * 1024);
    expect(outcome.tail.endsWith("THE-END")).toBe(true);
  });

  it("captures stderr in the tail", async () => {
    const outcome = await run({ argv: ["-e", "console.error('boom')"] });
    expect(outcome.kind === "exited" && outcome.tail.includes("boom")).toBe(true);
  });

  it("gives the child only the allowlisted environment", async () => {
    const outcome = await run({
      argv: ["-e", "process.stdout.write(Object.keys(process.env).sort().join(','))"],
      env: {
        PATH: process.env.PATH,
        HOME: "/home/runner",
        LANG: "C",
        TERM: "dumb",
        SECRET_TOKEN: "leak",
        DEV_MESH_DEVICE_TOKEN: "leak",
      },
    });
    expect(outcome.kind).toBe("exited");
    if (outcome.kind !== "exited") return;
    expect(outcome.tail).toBe("HOME,LANG,PATH,TERM");
  });

  it("kills the whole process group on timeout", async () => {
    const pidFile = join(work, "grandchild.pid");
    const script = `
      const { spawn } = require("node:child_process");
      const fs = require("node:fs");
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      setInterval(() => {}, 1000);
    `;
    const started = Date.now();
    const outcome = await run({ argv: ["-e", script], timeoutMs: 800 });
    expect(outcome.kind).toBe("timed_out");
    expect(Date.now() - started).toBeLessThan(10_000);
    const { readFileSync } = await import("node:fs");
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    // The grandchild must be gone (or about to be reaped).
    const deadline = Date.now() + 3_000;
    let alive = true;
    while (alive && Date.now() < deadline) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  });

  it("escalates to SIGKILL when the child ignores SIGTERM", async () => {
    const outcome = await run({
      argv: ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
      timeoutMs: 300,
      killGraceMs: 200,
    });
    expect(outcome.kind).toBe("timed_out");
  });

  it("cancel stops a running child and reports the reason", async () => {
    const running = startExecution(input({ argv: ["-e", "setInterval(()=>{},1000)"] }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    running.cancel("daemon shutting down");
    const outcome = await running.result;
    expect(outcome).toMatchObject({ kind: "cancelled", reason: "daemon shutting down" });
  });

  it("rejects a cwd that is a symlink pointing outside the allowed prefixes", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    const allowed = join(root, "allowed");
    mkdirSync(allowed);
    symlinkSync(outside, join(allowed, "escape"));
    const outcome = await run({
      argv: ["-e", "process.stdout.write('ran')"],
      cwd: join(allowed, "escape"),
      allowedCwdPrefixes: [allowed],
    });
    expect(outcome.kind).toBe("cwd_rejected");
  });

  it("allows a symlinked prefix whose real target contains the cwd", async () => {
    const real = join(root, "real");
    mkdirSync(join(real, "sub"), { recursive: true });
    const link = join(root, "link");
    symlinkSync(real, link);
    const outcome = await run({
      argv: ["-e", "process.stdout.write(process.cwd())"],
      cwd: join(link, "sub"),
      allowedCwdPrefixes: [link],
    });
    expect(outcome.kind).toBe("exited");
    if (outcome.kind === "exited") expect(outcome.tail).toBe(join(real, "sub"));
  });

  it("rejects a missing cwd and a file used as cwd", async () => {
    expect((await run({ argv: ["-e", ""], cwd: join(work, "nope") })).kind).toBe("cwd_rejected");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(work, "file"), "x");
    expect((await run({ argv: ["-e", ""], cwd: join(work, "file") })).kind).toBe("cwd_rejected");
  });

  it("rejects everything when no prefix is allowed, and ignores a root prefix", async () => {
    expect((await run({ argv: ["-e", ""], allowedCwdPrefixes: [] })).kind).toBe("cwd_rejected");
    expect((await run({ argv: ["-e", ""], allowedCwdPrefixes: ["/"] })).kind).toBe("cwd_rejected");
  });

  it("reports a missing executable as spawn_failed", async () => {
    const outcome = await run({ executable: join(work, "does-not-exist"), argv: [] });
    expect(outcome.kind).toBe("spawn_failed");
  });
});

describe("resolveAllowedCwd", () => {
  it("rejects a relative or unclean path before touching the filesystem", async () => {
    expect((await resolveAllowedCwd("relative/dir", [root])).ok).toBe(false);
    expect((await resolveAllowedCwd(`${work}/../work`, [root])).ok).toBe(false);
  });

  it("does not treat a sibling with a common name prefix as inside the prefix", async () => {
    const sibling = join(root, "work-evil");
    mkdirSync(sibling);
    expect((await resolveAllowedCwd(sibling, [work])).ok).toBe(false);
  });
});
