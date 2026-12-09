import type { ActionSignerKey } from "@dev-mesh/application";
import type { DeviceAuth, MeshResult } from "@dev-mesh/domain/repositories";
import type { Device, LocalCredentials } from "@dev-mesh/domain/schemas";
import type { TrustCacheStore } from "../storage/trustCache";

export interface DeviceLister {
  listDevices(auth: DeviceAuth): MeshResult<Device[]>;
}

/**
 * The owner keys a runner accepts run signatures from.
 *
 * The KEYS come only from the local trust cache (pinned through the SAS at
 * pairing; this device's own key counts when it is an owner). The control
 * plane contributes exactly one thing: it can take a key AWAY (revoked, a
 * different key reported, or no longer an owner). It can never add one.
 * Without a successful device list the cache starts empty, so the runner
 * refuses everything until it has seen the list at least once.
 */
export class OwnerKeyCache {
  private keys: ActionSignerKey[] = [];
  private refreshedOnce = false;

  constructor(
    private readonly trust: TrustCacheStore,
    private readonly plane: DeviceLister,
  ) {}

  current(): readonly ActionSignerKey[] {
    return this.keys;
  }

  /** Keeps the previous keys when the control plane cannot be reached. Returns false then. */
  async refresh(auth: DeviceAuth, credentials: LocalCredentials): Promise<boolean> {
    let devices: Device[];
    try {
      const listed = await this.plane.listDevices(auth);
      if (listed.error) return this.refreshedOnce;
      devices = listed.data;
    } catch {
      return this.refreshedOnce;
    }
    const byId = new Map(devices.map((device) => [device.id, device]));
    const pins = (await this.trust.load()).devices;
    const keys: ActionSignerKey[] = [];
    for (const [deviceId, pin] of Object.entries(pins)) {
      if (pin.role !== "owner") continue;
      const live = byId.get(deviceId);
      if (
        live === undefined ||
        live.revokedAt !== undefined ||
        live.role !== "owner" ||
        live.signPublicKey !== pin.signPublicKey
      ) {
        continue;
      }
      keys.push({ deviceId, signPublicKey: pin.signPublicKey, role: "owner" });
    }
    if (
      credentials.role === "owner" &&
      !keys.some((key) => key.deviceId === credentials.deviceId)
    ) {
      const self = byId.get(credentials.deviceId);
      if (self !== undefined && self.revokedAt === undefined) {
        keys.push({
          deviceId: credentials.deviceId,
          signPublicKey: credentials.signPublicKey,
          role: "owner",
        });
      }
    }
    this.keys = keys;
    this.refreshedOnce = true;
    return true;
  }
}
