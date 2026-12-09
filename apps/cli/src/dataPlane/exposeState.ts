import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { configDir, readPrivateFile, writePrivateFile } from "../storage/credentials";

export const EXPOSED_FILE_NAME = "exposed.json";

const ExposureSchema = z.object({
  port: z.number().int().min(1).max(65_535),
  host: z.enum(["127.0.0.1", "::1"]),
  httpsPort: z.number().int(),
  path: z.string(),
  label: z.string(),
  projectTag: z.string().optional(),
  url: z.string(),
  /** The `dev-mesh expose` process that holds this exposure open. */
  pid: z.number().int().nonnegative(),
  /** Best-effort identity of that process (see {@link processStamp}); guards against pid reuse. */
  pidStamp: z.string().max(64).optional(),
  startedAt: z.number().int().nonnegative(),
});
export type Exposure = z.infer<typeof ExposureSchema>;

const FileSchema = z.object({
  version: z.literal(1),
  /** Keyed by local port. */
  exposures: z.record(z.string(), z.unknown()),
});

/**
 * `<home>/.dev-mesh/exposed.json` (mode `0600`): what `dev-mesh expose` has
 * published on this machine. It is how `unexpose` finds the Tailscale mount
 * to remove and how a running `expose` learns it was unexposed. No secret in it.
 */
export class ExposeStore {
  readonly path: string;

  constructor(home: string) {
    this.path = join(configDir(home), EXPOSED_FILE_NAME);
  }

  async all(): Promise<Exposure[]> {
    try {
      const raw = await readPrivateFile(this.path);
      if (raw === undefined) return [];
      const file = FileSchema.safeParse(JSON.parse(raw));
      if (!file.success) return [];
      const out: Exposure[] = [];
      for (const value of Object.values(file.data.exposures)) {
        const parsed = ExposureSchema.safeParse(value);
        if (parsed.success) out.push(parsed.data);
      }
      return out.sort((a, b) => a.port - b.port);
    } catch {
      return [];
    }
  }

  async get(port: number): Promise<Exposure | undefined> {
    return (await this.all()).find((e) => e.port === port);
  }

  async put(exposure: Exposure): Promise<void> {
    const all = (await this.all()).filter((e) => e.port !== exposure.port);
    this.write([...all, exposure]);
  }

  async remove(port: number): Promise<void> {
    const all = await this.all();
    if (all.some((e) => e.port === port)) this.write(all.filter((e) => e.port !== port));
  }

  private write(exposures: readonly Exposure[]): void {
    const body = Object.fromEntries(exposures.map((e) => [String(e.port), e]));
    writePrivateFile(this.path, `${JSON.stringify({ version: 1, exposures: body }, null, 2)}\n`);
  }
}

/**
 * A string that identifies one run of the process `pid` (its start time on Linux:
 * field 22 of `/proc/<pid>/stat`, in clock ticks since boot). `null` where the
 * platform offers no cheap way (macOS, Windows): callers then fall back to the
 * pid alone. Best effort, not a security boundary.
 */
export function processStamp(pid: number): string | null {
  if (pid <= 0) return null;
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
    // `comm` is in parentheses and may contain spaces or parentheses: split after the LAST ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const startTime = fields[19];
    return startTime !== undefined && /^\d+$/.test(startTime) ? startTime : null;
  } catch {
    return null;
  }
}

/**
 * Whether the process that wrote an exposure is still alive. A bare pid can be
 * reused by an unrelated process after a crash; when the record carries a
 * `stamp` and the platform can produce one, a different stamp means the pid now
 * belongs to somebody else, so the exposure is stale.
 */
export function isProcessAlive(pid: number, stamp?: string): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (stamp !== undefined) {
    const current = processStamp(pid);
    if (current !== null && current !== stamp) return false;
  }
  return true;
}
