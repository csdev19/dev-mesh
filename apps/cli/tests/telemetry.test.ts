import { describe, expect, it } from "vitest";
import { detectGit, repoFromRemote } from "../src/platform/git";
import type { CommandRunner, RunResult } from "../src/platform/process";
import {
  cpuPercent,
  createTelemetryCollector,
  memoryPercent,
  parseNvidiaSmi,
  parseRocmSmi,
  parseTailscaleStatus,
  sumCpuTimes,
  type HostFacts,
} from "../src/platform/telemetry";
import { formatDuration, parseDuration } from "../src/duration";

describe("telemetry parsing", () => {
  it("computes CPU as the busy share between two cumulative samples", () => {
    const first = sumCpuTimes([{ times: { user: 100, sys: 50, idle: 850 } }]);
    const second = sumCpuTimes([{ times: { user: 200, sys: 100, idle: 900 } }]);
    expect(cpuPercent(first, second)).toBe(75);
    expect(cpuPercent(first, first)).toBe(0);
    expect(cpuPercent(second, first)).toBe(0);
  });

  it("computes memory use and clamps nonsense", () => {
    expect(memoryPercent(16_000, 4_000)).toBe(75);
    expect(memoryPercent(0, 0)).toBe(0);
    expect(memoryPercent(1_000, 2_000)).toBe(0);
  });

  it("parses nvidia-smi (highest of several GPUs) and rejects noise", () => {
    expect(parseNvidiaSmi("12\n87\n")).toBe(87);
    expect(parseNvidiaSmi("NVIDIA-SMI has failed")).toBeNull();
    expect(parseNvidiaSmi("")).toBeNull();
  });

  it("parses rocm-smi JSON", () => {
    expect(parseRocmSmi('{"card0":{"GPU use (%)":"34"},"card1":{"GPU use (%)":"5"}}')).toBe(34);
    expect(parseRocmSmi("not json")).toBeNull();
    expect(parseRocmSmi("{}")).toBeNull();
  });

  it("takes the MagicDNS name of a running Tailscale, without the trailing dot", () => {
    const status = (state: string, dns: string) =>
      JSON.stringify({ BackendState: state, Self: { DNSName: dns } });
    expect(parseTailscaleStatus(status("Running", "goodspeed.tail1234.ts.net."))).toBe(
      "goodspeed.tail1234.ts.net",
    );
    expect(parseTailscaleStatus(status("Stopped", "goodspeed.tail1234.ts.net."))).toBeNull();
    expect(parseTailscaleStatus("{}")).toBeNull();
    expect(parseTailscaleStatus("garbage")).toBeNull();
  });
});

function host(overrides: Partial<HostFacts> = {}): HostFacts {
  let tick = 0;
  return {
    cpus: () => {
      tick += 1;
      return [{ times: { user: tick * 50, idle: tick * 50 } }];
    },
    totalMem: () => 1000,
    freeMem: () => 250,
    platform: "linux",
    arch: "x64",
    ...overrides,
  };
}

function runnerOf(tools: Record<string, RunResult>) {
  const calls: string[] = [];
  const run: CommandRunner = async (command) => {
    calls.push(command);
    return tools[command] ?? { ok: false, missing: true, stdout: "", code: -1 };
  };
  return { run, calls };
}

describe("createTelemetryCollector", () => {
  it("builds a snapshot from node:os and every optional probe", async () => {
    const { run } = runnerOf({
      "nvidia-smi": { ok: true, stdout: "40\n" },
      tailscale: {
        ok: true,
        stdout: JSON.stringify({ BackendState: "Running", Self: { DNSName: "box.ts.net." } }),
      },
    });
    const collector = createTelemetryCollector({ run, host: host() });
    expect(await collector.collect(2)).toEqual({
      cpuPct: 50,
      memPct: 75,
      gpu: { available: true, utilPct: 40 },
      tailscaleHost: "box.ts.net",
      activeRuns: 2,
    });
  });

  it("is non-fatal without any tool, and never probes a missing tool twice", async () => {
    const { run, calls } = runnerOf({});
    const collector = createTelemetryCollector({ run, host: host() });
    const snapshot = await collector.collect();
    expect(snapshot).toEqual({ cpuPct: 50, memPct: 75, gpu: { available: false }, activeRuns: 0 });
    await collector.collect();
    expect(calls.filter((c) => c === "nvidia-smi")).toHaveLength(1);
  });

  it("reports an Apple Silicon GPU as available without a utilization number", async () => {
    const { run } = runnerOf({});
    const collector = createTelemetryCollector({
      run,
      host: host({ platform: "darwin", arch: "arm64" }),
    });
    expect((await collector.collect()).gpu).toEqual({ available: true });
  });

  it("survives a probe that throws", async () => {
    const run: CommandRunner = async () => {
      throw new Error("spawn exploded");
    };
    const snapshot = await createTelemetryCollector({ run, host: host() }).collect();
    expect(snapshot.gpu).toEqual({ available: false });
  });
});

describe("git context", () => {
  it("parses owner/name from ssh, scp-like and https remotes", () => {
    for (const url of [
      "git@github.com:csdev19/dev-mesh.git",
      "https://github.com/csdev19/dev-mesh",
      "ssh://git@github.com/csdev19/dev-mesh.git/",
    ]) {
      expect(repoFromRemote(url)).toBe("csdev19/dev-mesh");
    }
    expect(repoFromRemote("")).toBeNull();
  });

  it("detects repo and branch, falls back to the folder name, and is empty outside a repo", async () => {
    const ok = (stdout: string): RunResult => ({ ok: true, stdout });
    const no: RunResult = { ok: false, missing: false, stdout: "", code: 128 };
    const make =
      (answers: Record<string, RunResult>): CommandRunner =>
      async (_c, args) =>
        answers[args[0] as string] ?? no;

    expect(
      await detectGit(
        make({
          "rev-parse": ok("/work/dev-mesh\n"),
          remote: ok("git@github.com:csdev19/dev-mesh.git\n"),
          "symbolic-ref": ok("feat/x\n"),
        }),
        "/work/dev-mesh",
      ),
    ).toEqual({ repo: "csdev19/dev-mesh", branch: "feat/x" });
    // No remote, detached HEAD.
    expect(await detectGit(make({ "rev-parse": ok("/work/dev-mesh\n") }), "/x")).toEqual({
      repo: "dev-mesh",
    });
    expect(await detectGit(make({}), "/tmp")).toEqual({});
  });
});

describe("durations", () => {
  it("parses units, defaults to seconds and rejects anything else", () => {
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("2m")).toBe(120_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration("7d")).toBe(7 * 86_400_000);
    expect(parseDuration("90")).toBe(90_000);
    for (const bad of ["", "0", "0m", "-5m", "soon", "31d", "2 weeks"]) {
      expect(parseDuration(bad)).toBeNull();
    }
  });

  it("formats durations compactly", () => {
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(120_000)).toBe("2m");
    expect(formatDuration(90 * 60_000)).toBe("1h 30m");
    expect(formatDuration(-5)).toBe("0s");
  });
});
