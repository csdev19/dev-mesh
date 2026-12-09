import { arch, cpus, freemem, platform, totalmem } from "node:os";
import type { TelemetrySnapshot } from "@dev-mesh/domain/schemas";
import type { CommandRunner } from "./process";

/** Cumulative CPU time of the machine, summed over all cores (`os.cpus()` times). */
export interface CpuTimes {
  readonly idle: number;
  readonly total: number;
}

export function sumCpuTimes(
  cores: readonly { readonly times: Readonly<Record<string, number>> }[],
): CpuTimes {
  let idle = 0;
  let total = 0;
  for (const core of cores) {
    for (const [name, value] of Object.entries(core.times)) {
      total += value;
      if (name === "idle") idle += value;
    }
  }
  return { idle, total };
}

const clampPct = (value: number): number =>
  Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value * 10) / 10)) : 0;

/** Busy percentage between two cumulative samples; 0 when no time passed. */
export function cpuPercent(previous: CpuTimes, next: CpuTimes): number {
  const total = next.total - previous.total;
  if (total <= 0) return 0;
  return clampPct((1 - (next.idle - previous.idle) / total) * 100);
}

export function memoryPercent(totalBytes: number, freeBytes: number): number {
  return totalBytes <= 0 ? 0 : clampPct(((totalBytes - freeBytes) / totalBytes) * 100);
}

/** `nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits`: one number per GPU. */
export function parseNvidiaSmi(output: string): number | null {
  const values = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d{1,3}(?:\.\d+)?$/.test(line))
    .map(Number);
  return values.length === 0 ? null : clampPct(Math.max(...values));
}

/** `rocm-smi --showuse --json`: `{ "card0": { "GPU use (%)": "12" } }`. */
export function parseRocmSmi(output: string): number | null {
  let json: unknown;
  try {
    json = JSON.parse(output);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null) return null;
  const values: number[] = [];
  for (const card of Object.values(json as Record<string, unknown>)) {
    if (typeof card !== "object" || card === null) continue;
    for (const [key, raw] of Object.entries(card as Record<string, unknown>)) {
      if (!/^GPU use/i.test(key)) continue;
      const value = Number.parseFloat(String(raw));
      if (Number.isFinite(value)) values.push(value);
    }
  }
  return values.length === 0 ? null : clampPct(Math.max(...values));
}

/**
 * `tailscale status --json`: the MagicDNS name of this machine, without the
 * trailing dot. `null` unless the daemon is running and has a name.
 */
export function parseTailscaleStatus(output: string): string | null {
  let json: unknown;
  try {
    json = JSON.parse(output);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null) return null;
  const status = json as { BackendState?: unknown; Self?: { DNSName?: unknown } };
  if (status.BackendState !== undefined && status.BackendState !== "Running") return null;
  const dns = status.Self?.DNSName;
  if (typeof dns !== "string") return null;
  const host = dns.replace(/\.$/, "");
  return host.length > 0 && host.length <= 253 ? host : null;
}

export interface GpuReading {
  readonly available: boolean;
  readonly utilPct?: number;
}

export interface HostFacts {
  readonly cpus: () => readonly { readonly times: Readonly<Record<string, number>> }[];
  readonly totalMem: () => number;
  readonly freeMem: () => number;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
}

export const nodeHostFacts: HostFacts = {
  cpus: () => cpus(),
  totalMem: totalmem,
  freeMem: freemem,
  platform: platform(),
  arch: arch(),
};

const TAILSCALE_BINARIES = [
  "tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
] as const;
/** Re-detect the MagicDNS name this often; it almost never changes. */
const TAILSCALE_REFRESH_MS = 10 * 60_000;

/** Probes the GPU, best effort: NVIDIA, then AMD ROCm, then Apple Silicon (no unprivileged utilization). */
export async function probeGpu(run: CommandRunner, host: HostFacts): Promise<GpuReading> {
  const nvidia = await run("nvidia-smi", [
    "--query-gpu=utilization.gpu",
    "--format=csv,noheader,nounits",
  ]);
  if (nvidia.ok) {
    const util = parseNvidiaSmi(nvidia.stdout);
    if (util !== null) return { available: true, utilPct: util };
  }
  const rocm = await run("rocm-smi", ["--showuse", "--json"]);
  if (rocm.ok) {
    const util = parseRocmSmi(rocm.stdout);
    if (util !== null) return { available: true, utilPct: util };
  }
  return { available: host.platform === "darwin" && host.arch === "arm64" };
}

/** MagicDNS name of this machine, or `null` when Tailscale is absent or stopped. */
export async function probeTailscaleHost(run: CommandRunner): Promise<string | null> {
  for (const binary of TAILSCALE_BINARIES) {
    const result = await run(binary, ["status", "--json"]);
    if (result.ok) return parseTailscaleStatus(result.stdout);
  }
  return null;
}

export interface TelemetryCollectorDeps {
  readonly run: CommandRunner;
  readonly host?: HostFacts;
  readonly now?: () => number;
}

export interface TelemetryCollector {
  /** Snapshot since the previous call (or since creation). Never throws. */
  collect(activeRuns?: number): Promise<TelemetrySnapshot>;
}

/**
 * Collects CPU and memory from `node:os`, plus the optional GPU and Tailscale
 * probes. Every probe is non-fatal: a missing tool just leaves its field out.
 * CPU is a delta, so the first `collect()` covers the time since creation.
 */
export function createTelemetryCollector(deps: TelemetryCollectorDeps): TelemetryCollector {
  const host = deps.host ?? nodeHostFacts;
  const now = deps.now ?? Date.now;
  // An uninstalled tool stays uninstalled: do not spawn it again on every sample.
  const missing = new Set<string>();
  const run: CommandRunner = async (command, args, options) => {
    if (missing.has(command)) return { ok: false, missing: true, stdout: "", code: -1 };
    const result = await deps.run(command, args, options);
    if (!result.ok && result.missing) missing.add(command);
    return result;
  };
  let previous = sumCpuTimes(host.cpus());
  let tailscale: { host: string | null; at: number } | null = null;

  return {
    async collect(activeRuns = 0) {
      const next = sumCpuTimes(host.cpus());
      const cpuPct = cpuPercent(previous, next);
      previous = next;

      let gpu: GpuReading = { available: false };
      try {
        gpu = await probeGpu(run, host);
      } catch {
        // A probe must never take the loop down.
      }
      if (tailscale === null || now() - tailscale.at >= TAILSCALE_REFRESH_MS) {
        let detected: string | null = null;
        try {
          detected = await probeTailscaleHost(run);
        } catch {
          // Same: optional.
        }
        tailscale = { host: detected, at: now() };
      }

      return {
        cpuPct,
        memPct: memoryPercent(host.totalMem(), host.freeMem()),
        gpu,
        ...(tailscale.host !== null ? { tailscaleHost: tailscale.host } : {}),
        activeRuns,
      };
    },
  };
}
