import { join } from "node:path";
import type { ITrustStore, PinnedDevice } from "@dev-mesh/domain/repositories";
import { DeviceRoleSchema } from "@dev-mesh/domain/schemas";
import { z } from "zod";
import { configDir, readPrivateFile, writePrivateFile } from "./credentials";

export const TRUST_CACHE_FILE_NAME = "trust-cache.json";

const PinnedEntrySchema = z.object({
  name: z.string(),
  role: DeviceRoleSchema,
  signPublicKey: z.string(),
  exchangePublicKey: z.string().optional(),
  pinnedAt: z.number(),
});

const TrustCacheSchema = z.object({
  /**
   * Version 2 holds only keys a human verified through the SAS. A version 1 file
   * (trust on first use, populated from the control plane's device list) is
   * ignored on purpose: nothing in it was ever verified.
   */
  version: z.literal(2),
  /** Pinned devices keyed by `deviceId`. Public keys only. */
  devices: z.record(z.string(), PinnedEntrySchema),
});
export type TrustCache = z.infer<typeof TrustCacheSchema>;

/**
 * `verified`: pinned and the keys still match. `unverified`: never pinned here.
 * `key-changed`: pinned, but the control plane now reports different keys.
 */
export type TrustVerdict = "verified" | "unverified" | "key-changed";

/**
 * `<home>/.dev-mesh/trust-cache.json` (mode `0600`): the public keys of devices
 * this machine paired with or approved, pinned from the SAS-verified record.
 * Keys that merely appear in the control plane's device list are never pinned.
 * Holds no secrets; it is private anyway to keep the device list off shared disks.
 */
export class TrustCacheStore implements ITrustStore {
  readonly path: string;

  constructor(
    home: string,
    private readonly now: () => number = Date.now,
  ) {
    this.path = join(configDir(home), TRUST_CACHE_FILE_NAME);
  }

  async load(): Promise<TrustCache> {
    try {
      const raw = await readPrivateFile(this.path);
      if (raw === undefined) return { version: 2, devices: {} };
      const parsed = TrustCacheSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : { version: 2, devices: {} };
    } catch {
      return { version: 2, devices: {} };
    }
  }

  async get(deviceId: string): Promise<PinnedDevice | null> {
    const entry = (await this.load()).devices[deviceId];
    if (entry === undefined) return null;
    return {
      deviceId,
      name: entry.name,
      role: entry.role,
      signPublicKey: entry.signPublicKey,
      ...(entry.exchangePublicKey !== undefined
        ? { exchangePublicKey: entry.exchangePublicKey }
        : {}),
    };
  }

  /** Records the keys a human just verified. Overwrites an older pin for the same id. */
  async pin(device: PinnedDevice): Promise<void> {
    const cache = await this.load();
    cache.devices[device.deviceId] = {
      name: device.name,
      role: device.role,
      signPublicKey: device.signPublicKey,
      ...(device.exchangePublicKey !== undefined
        ? { exchangePublicKey: device.exchangePublicKey }
        : {}),
      pinnedAt: this.now(),
    };
    writePrivateFile(this.path, `${JSON.stringify(cache, null, 2)}\n`);
  }

  /** Compares what the control plane reports with the pins; never writes. */
  async classify(
    devices: readonly {
      id: string;
      signPublicKey: string;
      exchangePublicKey?: string | undefined;
    }[],
  ): Promise<Record<string, TrustVerdict>> {
    const cache = await this.load();
    const verdicts: Record<string, TrustVerdict> = {};
    for (const device of devices) {
      const pinned = cache.devices[device.id];
      verdicts[device.id] =
        pinned === undefined
          ? "unverified"
          : pinned.signPublicKey === device.signPublicKey &&
              pinned.exchangePublicKey === device.exchangePublicKey
            ? "verified"
            : "key-changed";
    }
    return verdicts;
  }
}
