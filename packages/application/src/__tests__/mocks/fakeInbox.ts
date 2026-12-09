import { createMeshError, type MeshError } from "@dev-mesh/domain/errors";
import type {
  DeviceAuth,
  IInboxPort,
  ITelemetryPort,
  InboxPage,
  ListInboxItemsInput,
  MeshResult,
  SendInboxItemInput,
  SentInboxItem,
} from "@dev-mesh/domain/repositories";
import type {
  DeviceRole,
  InboxItemRecord,
  LocalCredentials,
  TelemetrySnapshot,
} from "@dev-mesh/domain/schemas";
import { hashToken } from "@dev-mesh/crypto";

const MAX_CIPHERTEXT_CHARS = 128 * 1024;

function failure<T>(code: MeshError["code"]): Awaited<MeshResult<T>> {
  return { data: null, error: createMeshError(code) };
}

function success<T>(data: T): Awaited<MeshResult<T>> {
  return { data, error: null };
}

interface KnownDevice {
  deviceId: string;
  role: DeviceRole;
  revoked: boolean;
}

/**
 * In-memory stand-in for `inboxItems.*` and `devices.updateTelemetry`. It
 * mirrors the Convex rules (guests may send but not report telemetry, owner or
 * source device may pin/remove, pinned items survive expiry) and records every
 * call as JSON so tests can assert what crossed the port.
 */
export class FakeInboxPlane implements IInboxPort, ITelemetryPort {
  now = 1_000_000;
  readonly items: InboxItemRecord[] = [];
  readonly telemetry = new Map<string, TelemetrySnapshot>();
  readonly calls: { method: string; args: string }[] = [];
  private readonly devices = new Map<string, KnownDevice>();
  private counter = 0;

  /** Registers a device the way pairing would; returns nothing, keyed by token hash. */
  async register(credentials: LocalCredentials): Promise<void> {
    this.devices.set(await hashToken(credentials.deviceToken), {
      deviceId: credentials.deviceId,
      role: credentials.role,
      revoked: false,
    });
  }

  async revoke(credentials: LocalCredentials): Promise<void> {
    const device = this.devices.get(await hashToken(credentials.deviceToken));
    if (device) device.revoked = true;
  }

  /** Everything the backend was ever sent, as one string. */
  transcript(): string {
    return this.calls.map((call) => `${call.method} ${call.args}`).join("\n");
  }

  /** The scheduled `deleteIfExpired` job: unpinned expired items go, pinned stay. */
  sweep(): void {
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      const item = this.items[i] as InboxItemRecord;
      if (item.expiresAt !== undefined && item.expiresAt <= this.now && !item.pinned) {
        this.items.splice(i, 1);
      }
    }
  }

  private record(method: string, args: unknown): void {
    this.calls.push({ method, args: JSON.stringify(args ?? null) });
  }

  private authenticate(auth: DeviceAuth): { device: KnownDevice } | { error: MeshError } {
    const device = this.devices.get(auth.tokenHash);
    if (!device) return { error: createMeshError("UNAUTHORIZED") };
    if (device.revoked) return { error: createMeshError("DEVICE_REVOKED") };
    return { device };
  }

  async send(auth: DeviceAuth, input: SendInboxItemInput): MeshResult<SentInboxItem> {
    this.record("send", { auth, input });
    const caller = this.authenticate(auth);
    if ("error" in caller) return { data: null, error: caller.error };
    if (input.ciphertext.length > MAX_CIPHERTEXT_CHARS) return failure("UNAUTHORIZED");
    this.counter += 1;
    const id = input.itemId ?? `item${this.counter}`;
    this.items.push({
      id,
      ciphertext: input.ciphertext,
      nonce: input.nonce,
      keyVersion: input.keyVersion,
      kind: input.kind,
      ...(input.sourceDeviceId !== undefined ? { sourceDeviceId: input.sourceDeviceId } : {}),
      pinned: false,
      createdAt: this.now,
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    });
    return success({ id, expiresAt: input.expiresAt });
  }

  async list(auth: DeviceAuth, input?: ListInboxItemsInput): MeshResult<InboxPage> {
    this.record("list", { auth, input });
    const caller = this.authenticate(auth);
    if ("error" in caller) return { data: null, error: caller.error };
    const limit = input?.limit ?? 50;
    const newestFirst = [...this.items].reverse();
    const start = input?.cursor === undefined ? 0 : Number(input.cursor);
    const items = newestFirst.slice(start, start + limit);
    const next = start + limit;
    return success({
      items,
      ...(next < newestFirst.length ? { nextCursor: String(next) } : {}),
    });
  }

  private mutate(
    method: string,
    auth: DeviceAuth,
    itemId: string,
    apply: (item: InboxItemRecord, index: number) => void,
  ): Awaited<MeshResult<void>> {
    this.record(method, { auth, itemId });
    const caller = this.authenticate(auth);
    if ("error" in caller) return { data: null, error: caller.error };
    const index = this.items.findIndex((item) => item.id === itemId);
    const item = this.items[index];
    if (!item) return failure("UNAUTHORIZED");
    const allowed =
      caller.device.role === "owner" || item.sourceDeviceId === caller.device.deviceId;
    if (!allowed) return failure("UNAUTHORIZED");
    apply(item, index);
    return success(undefined);
  }

  async togglePin(auth: DeviceAuth, itemId: string): MeshResult<void> {
    return this.mutate("togglePin", auth, itemId, (item, index) => {
      this.items[index] = { ...item, pinned: !item.pinned };
    });
  }

  async remove(auth: DeviceAuth, itemId: string): MeshResult<void> {
    return this.mutate("remove", auth, itemId, (_item, index) => {
      this.items.splice(index, 1);
    });
  }

  async updateTelemetry(auth: DeviceAuth, telemetry: TelemetrySnapshot): MeshResult<void> {
    this.record("updateTelemetry", { auth, telemetry });
    const caller = this.authenticate(auth);
    if ("error" in caller) return { data: null, error: caller.error };
    if (caller.device.role === "guest") return failure("UNAUTHORIZED");
    this.telemetry.set(caller.device.deviceId, telemetry);
    return success(undefined);
  }
}
