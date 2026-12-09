import { join } from "node:path";
import { z } from "zod";
import { configDir, readPrivateFile, writePrivateFile } from "./credentials";

export const TRUST_CACHE_FILE_NAME = "trust-cache.json";

const TrustedDeviceSchema = z.object({
  name: z.string(),
  signPublicKey: z.string(),
  exchangePublicKey: z.string().optional(),
  firstSeenAt: z.number(),
});
export type TrustedDevice = z.infer<typeof TrustedDeviceSchema>;

const TrustCacheSchema = z.object({
  version: z.literal(1),
  /** Devices this machine has seen, keyed by `deviceId`. Public keys only. */
  devices: z.record(z.string(), TrustedDeviceSchema),
});
export type TrustCache = z.infer<typeof TrustCacheSchema>;

export type TrustVerdict = "new" | "known" | "key-changed";

/**
 * `<home>/.dev-mesh/trust-cache.json` (mode `0600`): trust-on-first-use pins of
 * peer public keys, so a later change of a device's keys is surfaced.
 * Holds no secrets; it is private anyway to keep the device list off shared disks.
 */
export class TrustCacheStore {
  readonly path: string;

  constructor(home: string) {
    this.path = join(configDir(home), TRUST_CACHE_FILE_NAME);
  }

  async load(): Promise<TrustCache> {
    try {
      const raw = await readPrivateFile(this.path);
      if (raw === undefined) return { version: 1, devices: {} };
      const parsed = TrustCacheSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : { version: 1, devices: {} };
    } catch {
      return { version: 1, devices: {} };
    }
  }

  /** Pins unseen devices and reports which known ones now present different keys. */
  async observe(
    devices: readonly {
      id: string;
      name: string;
      signPublicKey: string;
      exchangePublicKey?: string | undefined;
    }[],
    now: number,
  ): Promise<Record<string, TrustVerdict>> {
    const cache = await this.load();
    const verdicts: Record<string, TrustVerdict> = {};
    let changed = false;
    for (const device of devices) {
      const pinned = cache.devices[device.id];
      if (pinned === undefined) {
        cache.devices[device.id] = {
          name: device.name,
          signPublicKey: device.signPublicKey,
          ...(device.exchangePublicKey !== undefined
            ? { exchangePublicKey: device.exchangePublicKey }
            : {}),
          firstSeenAt: now,
        };
        verdicts[device.id] = "new";
        changed = true;
      } else if (
        pinned.signPublicKey !== device.signPublicKey ||
        pinned.exchangePublicKey !== device.exchangePublicKey
      ) {
        verdicts[device.id] = "key-changed";
      } else {
        verdicts[device.id] = "known";
      }
    }
    if (changed) writePrivateFile(this.path, `${JSON.stringify(cache, null, 2)}\n`);
    return verdicts;
  }
}
