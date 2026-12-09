import {
  approveJoin,
  computeActionVersionHash,
  getPendingJoin,
  listInboxItems,
  openActionRunOutput,
  openPairing,
  openSealedWorkspaceKey,
  rejectJoin,
  removeInboxItem,
  revokeDevice,
  rotateWorkspaceKey,
  sendInboxItem,
  proposalFieldsOf,
  signActionProposal,
  toggleInboxItemPin,
  triggerActionRun,
  type AppResult,
  type ApproveJoinOutput,
  type ListInboxItemsOutput,
  type OpenPairingOutput,
  type PendingJoinView,
  type RotateWorkspaceKeyOutput,
  type SendInboxItemOutput,
} from "@dev-mesh/application";
import { hashToken, signKeyFingerprint } from "@dev-mesh/crypto";
import type { InboxPage, IInboxPort, IPairingPort } from "@dev-mesh/domain/repositories";
import {
  ActionDefinitionSchema,
  type ActionDefinition,
  type ActionRecord,
  type ActionRun,
  type ActionSpec,
  type DeviceRole,
} from "@dev-mesh/domain/schemas";
import type { TriggeredRun } from "@dev-mesh/domain/repositories";
import type { PendingJoinSnapshot, WebControlPlane } from "../control-plane/controlPlane";
import { can, canManageInboxItem, gate, type Capability } from "../roles/gating";
import { toLocalCredentials, type WebCredentials } from "../web-keystore/credentials";
import type { WebKeyStore } from "../web-keystore/keyStore";
import { asCredentialStore, asTrustStore } from "../web-keystore/portAdapters";
import { sanitizeRunOutput, type RunOutputResult } from "../views/runOutput";
import { createAttachPlan, type AttachPlan } from "../dataPlane/attach";

/**
 * What the browser knows about the host key a terminal attach will verify. On
 * first use nothing has vouched for the key except the control plane, so the
 * drawer shows the fingerprint and pins the key (`commit`) only once attached.
 */
export interface HostKeyTrust {
  /** No pairing pin and no earlier attach: the key comes from the control plane only. */
  readonly firstUse: boolean;
  /** Short fingerprint of the host key, as `dev-mesh devices` prints it on that machine. */
  readonly fingerprint: string;
  /** Remembers the key after the first successful attach; a no-op afterwards. */
  readonly commit: () => Promise<void>;
}

/** An attach plan together with what the browser knows about the host key it will verify. */
export type AttachPlanWithTrust = AttachPlan & { readonly hostKey: HostKeyTrust };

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

    // -- Actions -------------------------------------------------------------------
    /**
     * Signs and queues one run. Owner only (a guest or runner never reaches the
     * control plane), and only for an approved action whose catalog hash matches
     * its own fields, so a row altered in the control plane is never signed for.
     * The parameters are validated by `createSignedActionRun` with the rule the
     * runner applies; nothing but declared parameters can enter the signed run.
     */
    runAction: (input: {
      readonly action: ActionRecord;
      readonly params: Readonly<Record<string, string>>;
    }): Promise<AppResult<TriggeredRun>> =>
      guarded("triggerRun", async () => {
        const { action } = input;
        if (action.approvalStatus !== "approved") {
          return refuse("This action is not approved on its host, so it cannot run yet.");
        }
        const spec = specOf(action);
        if ((await computeActionVersionHash(spec)) !== action.versionHash) {
          return refuse("The catalog entry does not match its version hash. Reload and retry.");
        }
        return triggerActionRun(
          { actions: plane, ...(deps.now ? { now: deps.now } : {}) },
          {
            credentials: local,
            actionId: action.id,
            targetDeviceId: action.targetDeviceId,
            definition: spec,
            params: input.params,
          },
        );
      }),

    /**
     * Proposes an edit of an action on ANOTHER host. The proposal carries an
     * Ed25519 `proposerSignature` (`action-proposal/v2`) over the new version hash plus the slug, label and presets, which a host with
     * `--trust-owners` can verify; otherwise the edit waits in `pending_approval`
     * until `dev-mesh approve` runs on that host. Owner only.
     */
    proposeActionEdit: (input: {
      readonly action: ActionRecord;
      readonly definition: ActionDefinition;
    }): Promise<AppResult<ActionRecord>> =>
      guarded("editActions", async () => {
        const { action } = input;
        if (action.targetDeviceId === credentials.deviceId) {
          return refuse("An action is edited on its own host, not from this device.");
        }
        const definition = ActionDefinitionSchema.safeParse(input.definition);
        if (!definition.success) {
          return refuse(`The edited action is invalid: ${definition.error.message}`);
        }
        if (definition.data.slug !== action.slug) return refuse("The slug cannot be changed.");
        const versionHash = await computeActionVersionHash(definition.data);
        const proposedAt = (deps.now ?? Date.now)();
        const signature = await signActionProposal(local.signPrivateKey, {
          workspaceId: credentials.workspaceId,
          actionId: action.id,
          targetDeviceId: action.targetDeviceId,
          proposerDeviceId: credentials.deviceId,
          versionHash,
          issuedAt: proposedAt,
          // Signed too: the host writes these fields under the signed slug.
          ...proposalFieldsOf(definition.data),
        });
        if (signature.error) return { data: null, error: signature.error };
        return plane.proposeRemoteEdit(await authFor(local), {
          actionId: action.id,
          targetDeviceId: action.targetDeviceId,
          definition: definition.data,
          versionHash,
          proposerSignature: signature.data,
          proposedAt,
        });
      }),

    /**
     * Decrypts a run's 16 KB output tail under the key this device holds and
     * returns it sanitised for plain-text display. Owner only. The key never
     * leaves this function; a run sealed under another key version is reported
     * as such instead of attempting a decryption that cannot work.
     */
    openRunOutput: async (run: ActionRun): Promise<RunOutputResult> => {
      const denied = gate(role, "readRunOutput");
      if (denied.error !== null) return { kind: "failed", message: denied.error.message };
      if (run.outputCiphertext === undefined) return { kind: "none" };
      if (run.outputKeyVersion !== credentials.keyVersion) return { kind: "different_key" };
      const opened = await openActionRunOutput(
        { [credentials.keyVersion]: credentials.workspaceKey },
        // The AAD binds the run to THIS workspace, whatever the row claims.
        { ...run, workspaceId: credentials.workspaceId },
      );
      if (opened.error !== null) {
        return {
          kind: "failed",
          message: "Could not decrypt this output. It may have been altered.",
        };
      }
      return opened.data === null
        ? { kind: "none" }
        : { kind: "text", text: sanitizeRunOutput(opened.data) };
    },

    // -- Terminal (owner) ----------------------------------------------------------
    /**
     * Prepares one terminal attach: the opaque room id, this browser's identity and
     * a minter for single-use attach tickets signed with its owner key. A guest or
     * runner is refused here, before any key is read, so a terminal button that is
     * not rendered is not callable either. Which key the host must prove, in order:
     * the key pinned at pairing; else the key remembered from the first attach
     * (trust on first use: the drawer shows its fingerprint and calls `hostKey.commit`
     * once attached); else, for a first attach, the control plane's listing. A key that
     * differs from a pin is fatal and never replaces it.
     */
    attachTerminal: (input: {
      readonly targetDeviceId: string;
      readonly sessionName: string;
      readonly runnerSignPublicKey: string;
    }): Promise<AppResult<AttachPlanWithTrust>> =>
      guarded("openTerminal", async () => {
        const changed = () =>
          refuse<AttachPlanWithTrust>("Host key changed — re-pair or verify this device.");
        const withTrust = async (
          signPublicKey: string,
          firstUse: boolean,
        ): Promise<AppResult<AttachPlanWithTrust>> => {
          const planned = await createAttachPlan({
            credentials,
            targetDeviceId: input.targetDeviceId,
            sessionName: input.sessionName,
            runnerSignPublicKey: signPublicKey,
            ...(deps.now ? { now: deps.now } : {}),
          });
          if (planned.error !== null) return planned;
          const hostKey: HostKeyTrust = {
            firstUse,
            fingerprint: await signKeyFingerprint(signPublicKey),
            // Called by the drawer once the handshake proved the host holds this key.
            commit: async () => {
              if (!firstUse) return;
              await keyStore.pinHostKey(
                credentials.workspaceId,
                input.targetDeviceId,
                signPublicKey,
                (deps.now ?? Date.now)(),
              );
            },
          };
          return { data: { ...planned.data, hostKey }, error: null };
        };

        // A key verified at pairing outranks everything the control plane lists.
        const paired = await trust.get(input.targetDeviceId);
        if (paired !== null) {
          if (paired.signPublicKey !== input.runnerSignPublicKey) return changed();
          return withTrust(paired.signPublicKey, false);
        }
        // Otherwise the key remembered from the first attach; it is never updated.
        const seen = await keyStore.getHostKey(credentials.workspaceId, input.targetDeviceId);
        if (seen !== null) {
          if (seen !== input.runnerSignPublicKey) return changed();
          return withTrust(seen, false);
        }
        return withTrust(input.runnerSignPublicKey, true);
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

const refuse = <T>(message: string): AppResult<T> =>
  ({ data: null, error: { code: "INVALID_INPUT", message } }) as AppResult<T>;

/** The part of a catalog row the host approves and the version hash covers. */
function specOf(action: ActionRecord): ActionSpec {
  return {
    executable: action.executable,
    argsTemplate: action.argsTemplate,
    paramsSchema: action.paramsSchema,
    cwd: action.cwd,
    timeoutMs: action.timeoutMs,
  };
}

async function authFor(local: ReturnType<typeof toLocalCredentials>) {
  return { workspaceId: local.workspaceId, tokenHash: await hashToken(local.deviceToken) };
}
