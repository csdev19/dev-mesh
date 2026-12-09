import {
  approveJoin,
  getPendingJoin,
  listInboxItems,
  openPairing,
  openSealedWorkspaceKey,
  rejectJoin,
  removeInboxItem,
  revokeDevice,
  rotateWorkspaceKey,
  sendInboxItem,
  toggleInboxItemPin,
  type AppResult,
  type ApproveJoinOutput,
  type ListInboxItemsOutput,
  type OpenPairingOutput,
  type PendingJoinView,
  type RotateWorkspaceKeyOutput,
  type SendInboxItemOutput,
} from "@dev-mesh/application";
import { hashToken } from "@dev-mesh/crypto";
import type { InboxPage, IInboxPort, IPairingPort } from "@dev-mesh/domain/repositories";
import type { DeviceRole } from "@dev-mesh/domain/schemas";
import type { PendingJoinSnapshot, WebControlPlane } from "../control-plane/controlPlane";
import { can, canManageInboxItem, gate, type Capability } from "../roles/gating";
import { toLocalCredentials, type WebCredentials } from "../web-keystore/credentials";
import type { WebKeyStore } from "../web-keystore/keyStore";
import { asCredentialStore, asTrustStore } from "../web-keystore/portAdapters";

export interface DeviceActionsDeps {
  readonly credentials: WebCredentials;
  readonly plane: WebControlPlane;
  readonly keyStore: WebKeyStore;
  readonly now?: () => number;
}

export interface SendFromComposerInput {
  readonly text: string;
  readonly title?: string | undefined;
  /** The human confirmed text the scanner flagged as a secret. */
  readonly confirmed: boolean;
  /** Stable per composer submission, so a retried tap does not duplicate the item. */
  readonly itemId?: string | undefined;
}

/**
 * Everything the signed-in browser device can do, each call behind the role
 * gate and running the same application use case the CLI runs. A guest that
 * somehow reaches an owner operation gets `UNAUTHORIZED` before any request is
 * built, so a control that is not rendered is not callable either.
 */
export function createDeviceActions(deps: DeviceActionsDeps) {
  const { credentials, plane, keyStore } = deps;
  const local = toLocalCredentials(credentials);
  const trust = asTrustStore(keyStore);
  const credentialStore = asCredentialStore(keyStore);
  const role = credentials.role;

  /** Runs `run` only when the role has `capability`. */
  async function guarded<T>(capability: Capability, run: () => Promise<AppResult<T>>) {
    const denied = gate(role, capability);
    return denied.error !== null ? { data: null, error: denied.error } : run();
  }

  return {
    role,
    can: (capability: Capability) => can(role, capability),

    // -- Pairing (owner) ---------------------------------------------------------
    openPairing: (): Promise<AppResult<OpenPairingOutput>> =>
      guarded("approvePairing", () => openPairing({ pairing: plane }, { credentials: local })),

    /**
     * SAS and pending record for a session, computed by the use case from a
     * snapshot the live subscription delivered, so the screen and the approval
     * check run the same code on the same data.
     */
    pendingView: (
      sessionId: string,
      code: string,
      snapshot: PendingJoinSnapshot,
    ): Promise<AppResult<PendingJoinView>> =>
      guarded("approvePairing", () =>
        getPendingJoin(
          {
            pairing: {
              ...plane,
              getPending: async () => ({ data: snapshot, error: null }),
            } satisfies IPairingPort,
          },
          { credentials: local, sessionId, code },
        ),
      ),

    approveJoin: (input: {
      sessionId: string;
      code: string;
      assignedRole: DeviceRole;
      confirmedSas: string;
    }): Promise<AppResult<ApproveJoinOutput>> =>
      guarded("approvePairing", () =>
        approveJoin({ workspaces: plane, pairing: plane, trust }, { credentials: local, ...input }),
      ),

    rejectJoin: (sessionId: string): Promise<AppResult<null>> =>
      guarded("approvePairing", () =>
        rejectJoin({ pairing: plane }, { credentials: local, sessionId }),
      ),

    // -- Devices (owner) ---------------------------------------------------------
    revokeDevice: (deviceId: string): Promise<AppResult<null>> =>
      guarded("revokeDevice", () =>
        revokeDevice({ workspaces: plane }, { credentials: local, deviceId }),
      ),

    rotateKey: (): Promise<AppResult<RotateWorkspaceKeyOutput>> =>
      guarded("rotateKey", () =>
        rotateWorkspaceKey(
          { workspaces: plane, credentials: credentialStore, trust },
          { credentials: local },
        ),
      ),

    /**
     * Picks up a rotated key sealed to this device, if one is waiting. Resolves to
     * the new key version, or `null` when this device is already current.
     */
    syncKey: (): Promise<AppResult<number | null>> =>
      guarded("syncKey", async () => {
        const auth = await authFor(local);
        const pending = await plane.getPendingWorkspaceKey(auth);
        if (pending.error) return { data: null, error: pending.error };
        if (pending.data === null) return { data: null as number | null, error: null };
        const key = await openSealedWorkspaceKey({
          credentials: local,
          trust,
          encryptedWorkspaceKey: pending.data.encryptedWorkspaceKey,
          keyVersion: pending.data.keyVersion,
        });
        if (key.error) return { data: null, error: key.error };
        const saved = await keyStore.save({
          ...credentials,
          workspaceKey: key.data,
          keyVersion: pending.data.keyVersion,
        });
        if (saved.error) {
          return {
            data: null,
            error: { code: "INVALID_INPUT" as const, message: saved.error.message },
          };
        }
        const acknowledged = await plane.acknowledgeKeyVersion(auth, pending.data.keyVersion);
        if (acknowledged.error) return { data: null, error: acknowledged.error };
        return { data: pending.data.keyVersion as number | null, error: null };
      }),

    // -- Inbox (every role) ------------------------------------------------------
    sendInbox: (input: SendFromComposerInput): Promise<AppResult<SendInboxItemOutput>> =>
      guarded("sendInbox", () =>
        sendInboxItem(
          { inbox: plane, ...(deps.now ? { now: deps.now } : {}) },
          {
            credentials: local,
            text: input.text,
            ...(input.title ? { title: input.title } : {}),
            sourceHost: "web",
            confirmed: input.confirmed,
            ...(input.itemId ? { itemId: input.itemId } : {}),
          },
        ),
      ),

    /** Decrypts a page the live subscription delivered; one bad row never hides the rest. */
    decryptInbox: (page: InboxPage): Promise<AppResult<ListInboxItemsOutput>> =>
      listInboxItems(
        {
          inbox: { ...plane, list: async () => ({ data: page, error: null }) } satisfies IInboxPort,
        },
        { credentials: local },
      ),

    togglePin: (item: {
      id: string;
      sourceDeviceId?: string | undefined;
    }): Promise<AppResult<null>> =>
      guardedItem(item, () =>
        toggleInboxItemPin({ inbox: plane }, { credentials: local, itemId: item.id }),
      ),

    removeItem: (item: {
      id: string;
      sourceDeviceId?: string | undefined;
    }): Promise<AppResult<null>> =>
      guardedItem(item, () =>
        removeInboxItem({ inbox: plane }, { credentials: local, itemId: item.id }),
      ),
  };

  async function guardedItem<T>(
    item: { sourceDeviceId?: string | undefined },
    run: () => Promise<AppResult<T>>,
  ): Promise<AppResult<T>> {
    if (!canManageInboxItem(role, credentials.deviceId, item.sourceDeviceId)) {
      return {
        data: null,
        error: {
          code: "UNAUTHORIZED",
          message: "Only an owner or the device that sent this item can change it.",
        },
      } as AppResult<T>;
    }
    return run();
  }
}

export type DeviceActions = ReturnType<typeof createDeviceActions>;

async function authFor(local: ReturnType<typeof toLocalCredentials>) {
  return { workspaceId: local.workspaceId, tokenHash: await hashToken(local.deviceToken) };
}
