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

/** Whether a process with this pid is alive (signal 0 probes without sending anything). */
export function isProcessAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
