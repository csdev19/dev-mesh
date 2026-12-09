import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeParams } from "../src/runner/actionRunner";
import { sanitizeForTerminal, sanitizeInline, sanitizingLogger } from "../src/sanitize";
import { TestDevice, newBackend, pairDevices, type Backend } from "./support/harness";

const URL = "https://mesh.example.convex.cloud";

/** OSC-52 clipboard write, CSI clear screen, C1 forms of both, and an RLO filename spoof. */
const PAYLOADS: Record<string, string> = {
  osc52: "\u001b]52;c;ZXZpbA==\u0007",
  csi: "\u001b[2J\u001b[31m",
  c1Csi: "\u009b2J",
  c1Osc: "\u009d52;c;ZXZpbA==\u009c",
  rlo: "invoice\u202egnp.exe",
  isolate: "a\u2066b\u2069",
  separators: "x\u2028y\u2029z",
  carriageReturn: "ok\rFAKE",
};

const DANGEROUS =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

describe("sanitize helpers", () => {
  it("escape every payload visibly instead of dropping it", () => {
    for (const [name, payload] of Object.entries(PAYLOADS)) {
      for (const clean of [sanitizeInline(payload), sanitizeForTerminal(payload)]) {
        expect(DANGEROUS.test(clean), name).toBe(false);
        expect(clean, name).toContain("\\u{");
      }
    }
    expect(sanitizeInline("\u001b[2J")).toBe("\\u{1b}[2J");
    expect(sanitizeInline("a\u009bb")).toBe("a\\u{9b}b");
    expect(sanitizeInline("x\u202ey")).toBe("x\\u{202e}y");
  });

  it("keeps layout in multi-line text and escapes it in single-line text", () => {
    expect(sanitizeForTerminal("one\r\ntwo\tthree")).toBe("one\ntwo\tthree");
    expect(sanitizeInline("one\ntwo")).toBe("one\\u{a}two");
  });

  it("describeParams never emits a raw control or bidi character", () => {
    for (const [name, payload] of Object.entries(PAYLOADS)) {
      const line = describeParams({ [`p${payload}`]: `v${payload}` });
      expect(DANGEROUS.test(line), name).toBe(false);
    }
  });

  it("sanitizingLogger neutralises every line", () => {
    const lines: string[] = [];
    const log = sanitizingLogger({
      info: (l: string) => lines.push(l),
      warn: (l: string) => lines.push(l),
    });
    log.info(`run ${PAYLOADS.osc52}`);
    log.warn(`run ${PAYLOADS.rlo}`);
    expect(lines.every((line) => !DANGEROUS.test(line))).toBe(true);
    expect(lines[0]).toContain("\\u{1b}]52");
  });
});

describe("a hostile control plane cannot write to the terminal", () => {
  let t: Backend;
  let owner: TestDevice;
  let runner: TestDevice;
  let work: string;

  beforeEach(async () => {
    t = newBackend();
    owner = new TestDevice("goodspeed", t);
    runner = new TestDevice("pixel-laptop", t);
    work = realpathSync(mkdtempSync(join(tmpdir(), "dev-mesh-work-")));
    expect(await owner.run("init", "--convex", URL, "--name", "goodspeed")).toBe(0);
    await pairDevices(owner, runner, URL, "runner");
    runner.cwd = work;
    expect(await runner.run("actions", "policy", "--allow-cwd", work)).toBe(0);
    expect(
      await runner.run("actions", "add", "build", "--exe", "/bin/echo", "--cwd", work),
      runner.output,
    ).toBe(0);
    expect(await runner.run("actions", "sync"), runner.output).toBe(0);
  });

  afterEach(() => {
    owner.dispose();
    runner.dispose();
    rmSync(work, { recursive: true, force: true });
  });

  /** Appends `payload` to every string under the given keys, at any depth. */
  function poison(keys: readonly string[], payload: string) {
    const walk = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(walk);
      if (typeof value === "object" && value !== null) {
        return Object.fromEntries(
          Object.entries(value).map(([key, inner]) => [
            key,
            keys.includes(key) && typeof inner === "string" ? inner + payload : walk(inner),
          ]),
        );
      }
      return value;
    };
    return walk;
  }

  it("`devices`, `status`, `approve` and `run` print payloads only as visible escapes", async () => {
    const keys = ["name", "label", "slug", "rejectionReason", "message"];
    for (const [name, payload] of Object.entries(PAYLOADS)) {
      owner.tap = poison(keys, payload);
      owner.stdout.length = 0;
      owner.stderr.length = 0;
      await owner.run("devices");
      await owner.run("status");
      await owner.run("run", "pixel-laptop", "build");
      expect(DANGEROUS.test(owner.output), `owner ${name}`).toBe(false);

      runner.tap = poison(keys, payload);
      runner.stdout.length = 0;
      runner.stderr.length = 0;
      await runner.run("approve");
      await runner.run("approve", `build${payload}`);
      await runner.run("actions", "list");
      expect(DANGEROUS.test(runner.output), `runner ${name}`).toBe(false);
    }
  });

  it("never lists a hostile pending row as approvable, and escapes the selector it echoes", async () => {
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("actions").collect())[0];
      if (row) await ctx.db.patch(row._id, { approvalStatus: "pending_approval" as const });
    });
    // The adapter drops rows whose definition no longer validates (they hold the payload).
    runner.tap = poison(["slug", "label"], PAYLOADS.osc52 as string);
    expect(await runner.run("approve"), runner.output).toBe(0);
    expect(runner.output).toContain("Nothing is waiting for approval");
    expect(await runner.run("approve", `build${PAYLOADS.osc52 as string}`)).not.toBe(0);
    expect(DANGEROUS.test(runner.output)).toBe(false);
    expect(runner.output).toContain("\\u{1b}]52;c;ZXZpbA==\\u{7}");
  });
});
