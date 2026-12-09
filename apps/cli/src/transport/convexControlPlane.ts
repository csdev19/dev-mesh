import { makeFunctionReference } from "convex/server";
import { createMeshError, isMeshErrorCode, type MeshError } from "@dev-mesh/domain/errors";
import type {
  ActionRunPage,
  ApprovePairingInput,
  ClaimRunInput,
  CompleteRunInput,
  CreateWorkspaceInput,
  CreateWorkspaceOutput,
  DeviceAuth,
  IActionPort,
  IInboxPort,
  IPairingPort,
  ITelemetryPort,
  IRunStreamPort,
  IWorkspaceStore,
  InboxPage,
  ListActionsInput,
  ListInboxItemsInput,
  ListRunsInput,
  MeshResult,
  OpenPairingInput,
  OpenedPairing,
  PairingSessionView,
  ProposeRemoteEditInput,
  RunStreamHandlers,
  SealedKeyForDevice,
  SendInboxItemInput,
  SentInboxItem,
  SetActionApprovalInput,
  SubmitPairingRequestInput,
  SubmittedPairingRequest,
  TriggerRunInput,
  TriggeredRun,
  Unsubscribe,
  UpsertActionFromHostInput,
  WorkspaceRecord,
} from "@dev-mesh/domain/repositories";
import {
  ActionRecordSchema,
  ActionRunSchema,
  DeviceSchema,
  InboxItemRecordSchema,
  PairingStatusSchema,
  PendingDeviceSchema,
  type ActionRecord,
  type ActionRun,
  type Device,
  type InboxItemRecord,
  type PairingStatus,
  type PendingDevice,
  type TelemetrySnapshot,
} from "@dev-mesh/domain/schemas";
import { z } from "zod";
import type { ConvexLike } from "./convexClient";

const SubmittedRequestSchema = z.object({
  sessionId: z.string().min(1),
  owner: z.object({
    deviceId: z.string().min(1),
    name: z.string(),
    signPublicKey: z.string().min(1),
  }),
});
const ApprovedSchema = z.object({ deviceId: z.string().min(1) });
const SentItemSchema = z.object({ id: z.string().min(1), expiresAt: z.number().optional() });
const InboxPageSchema = z.object({
  items: z.array(z.unknown()),
  nextCursor: z.string().optional(),
});
const TriggeredRunSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  status: z.literal("queued"),
});
const SessionTokenSchema = z.object({ sessionToken: z.string().min(1) });
const PresenceEntrySchema = z.object({
  deviceId: z.string().min(1),
  online: z.boolean(),
  lastDisconnected: z.number(),
});
const DeviceTelemetryViewSchema = z.object({
  id: z.string().min(1),
  telemetry: z
    .object({
      cpuPct: z.number(),
      memPct: z.number(),
      gpuAvailable: z.boolean(),
      gpuUtilPct: z.number().optional(),
      activeRuns: z.number(),
      updatedAt: z.number(),
    })
    .optional(),
});

const DirectoryTransportSchema = z.enum(["tailscale_serve", "e2ee_relay"]);
const SessionRowSchema = z.object({
  id: z.string(),
  deviceId: z.string(),
  tmuxName: z.string(),
  windows: z.number(),
  attachedClients: z.number(),
  transport: DirectoryTransportSchema,
  endpointUrl: z.string(),
  updatedAt: z.number(),
});
const PreviewRowSchema = z.object({
  id: z.string(),
  deviceId: z.string(),
  localPort: z.number(),
  label: z.string(),
  projectTag: z.string().optional(),
  transport: DirectoryTransportSchema,
  httpsUrl: z.string(),
  active: z.boolean(),
  updatedAt: z.number(),
});
const CountsSchema = z.object({ count: z.number(), removed: z.number() });
const RemovedSchema = z.object({ removed: z.number() });

/** A tmux session pointer a host publishes (no PTY byte ever enters Convex). */
export interface SessionPointer {
  readonly tmuxName: string;
  readonly windows: number;
  readonly attachedClients: number;
  readonly transport: "tailscale_serve" | "e2ee_relay";
  readonly endpointUrl: string;
}
/** A session row as the directory lists it. */
export type SessionRow = z.infer<typeof SessionRowSchema>;
/** A preview a host publishes. */
export interface PreviewPointer {
  readonly localPort: number;
  readonly label: string;
  readonly projectTag?: string | undefined;
  readonly transport: "tailscale_serve" | "e2ee_relay";
  readonly httpsUrl: string;
  readonly active?: boolean | undefined;
}
/** A preview row as the directory lists it. */
export type PreviewRow = z.infer<typeof PreviewRowSchema>;

/** Presence of one device, as `presence.list` reports it. */
export type PresenceEntry = z.infer<typeof PresenceEntrySchema>;
/** The last telemetry snapshot a device stored, as `devices.list` reports it. */
export type StoredTelemetry = NonNullable<z.infer<typeof DeviceTelemetryViewSchema>["telemetry"]>;

const query = (name: string) => makeFunctionReference<"query">(name);
const mutation = (name: string) => makeFunctionReference<"mutation">(name);

/**
 * The public Convex functions of `@dev-mesh/convex-api`, addressed by name.
 * Name-based references keep the CLI free of a dependency on the backend
 * package; the contract is exercised end to end by `tests/cliFlow.test.ts`.
 */
const api = {
  workspaces: { create: mutation("workspaces:create"), get: query("workspaces:get") },
  devices: {
    list: query("devices:list"),
    revoke: mutation("devices:revoke"),
    updateKeyVersion: mutation("devices:updateKeyVersion"),
    getMyEncryptedKey: query("devices:getMyEncryptedKey"),
    updateTelemetry: mutation("devices:updateTelemetry"),
  },
  inboxItems: {
    send: mutation("inboxItems:send"),
    list: query("inboxItems:list"),
    togglePin: mutation("inboxItems:togglePin"),
    remove: mutation("inboxItems:remove"),
  },
  presence: {
    heartbeat: mutation("presence:heartbeat"),
    list: query("presence:list"),
    disconnect: mutation("presence:disconnect"),
  },
  actions: {
    upsertFromHost: mutation("actions:upsertFromHost"),
    proposeRemoteEdit: mutation("actions:proposeRemoteEdit"),
    setApprovalStatus: mutation("actions:setApprovalStatus"),
    list: query("actions:list"),
    remove: mutation("actions:remove"),
  },
  actionRuns: {
    trigger: mutation("actionRuns:trigger"),
    claim: mutation("actionRuns:claim"),
    complete: mutation("actionRuns:complete"),
    listQueuedForTarget: query("actionRuns:listQueuedForTarget"),
    listRecent: query("actionRuns:listRecent"),
  },
  sessions: {
    replaceForDevice: mutation("sessions:replaceForDevice"),
    clearForDevice: mutation("sessions:clearForDevice"),
    list: query("sessions:list"),
  },
  previews: {
    upsert: mutation("previews:upsert"),
    deactivate: mutation("previews:deactivate"),
    replaceForDevice: mutation("previews:replaceForDevice"),
    clearForDevice: mutation("previews:clearForDevice"),
    list: query("previews:list"),
  },
  pairingSessions: {
    open: mutation("pairingSessions:open"),
    submitRequest: mutation("pairingSessions:submitRequest"),
    getPending: query("pairingSessions:getPending"),
    approve: mutation("pairingSessions:approve"),
    cancel: mutation("pairingSessions:cancel"),
    getSession: query("pairingSessions:getSession"),
    ackClaim: mutation("pairingSessions:ackClaim"),
  },
} as const;

/**
 * Error from the control plane. Besides the seven domain codes, `convex-api`
 * also returns `INVALID_ARGUMENT` and `CONFLICT`; they pass through unchanged
 * so the CLI can print them, although `MeshError`'s union does not name them.
 */
type ApiErrorLike = { readonly code: string; readonly message: string };

function toMeshError(error: ApiErrorLike): MeshError {
  return isMeshErrorCode(error.code)
    ? createMeshError(error.code, error.message)
    : (error as MeshError);
}

function malformed(what: string): MeshError {
  return toMeshError({
    code: "INVALID_ARGUMENT",
    message: `Unexpected ${what} from the control plane.`,
  });
}

/** Drops `undefined` fields: Convex rejects them in arguments. */
function defined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Unwraps the `{ data, error }` envelope every `convex-api` function returns
 * into a domain `Result`, optionally mapping the payload. A payload that does
 * not map is reported as a malformed response, never trusted.
 */
async function call<T, U = T>(
  request: Promise<unknown>,
  map?: (data: T) => U | null,
  what = "response",
): MeshResult<U> {
  const envelope = (await request) as {
    data: T | null;
    error: ApiErrorLike | null;
  } | null;
  if (envelope === null || typeof envelope !== "object" || !("error" in envelope)) {
    return { data: null, error: malformed(what) };
  }
  if (envelope.error !== null) return { data: null, error: toMeshError(envelope.error) };
  const mapped = map ? map(envelope.data as T) : (envelope.data as unknown as U);
  return mapped === null ? { data: null, error: malformed(what) } : { data: mapped, error: null };
}

const authArgs = (auth: DeviceAuth) => ({
  workspaceId: auth.workspaceId,
  tokenHash: auth.tokenHash,
});

function parseDevice(raw: unknown): Device | null {
  const parsed = DeviceSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Convex rejects `undefined` anywhere in arguments, nested objects included. */
function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function parseAction(raw: unknown): ActionRecord | null {
  const parsed = ActionRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseRun(raw: unknown): ActionRun | null {
  const parsed = ActionRunSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Handlers of the raw queue subscription: rows are NOT trusted or parsed. */
export interface RawRunRowHandlers {
  readonly onRows: (rows: readonly unknown[]) => void;
  readonly onError: (error: MeshError) => void;
}

export interface ConvexControlPlaneOptions {
  /**
   * The calling device. Needed only for key rotation: `convex-api` seals to
   * "every OTHER active device", while the use case also seals to the caller.
   */
  readonly selfDeviceId?: string | undefined;
  /** Polling period of {@link ConvexControlPlane.subscribeQueuedRunRows} on a client without `onUpdate`. */
  readonly pollIntervalMs?: number | undefined;
}

/**
 * Implements the application ports on top of the `convex-api` functions.
 * Contains no business rules: it translates arguments and envelopes only.
 */
export class ConvexControlPlane
  implements IWorkspaceStore, IPairingPort, IInboxPort, ITelemetryPort, IActionPort, IRunStreamPort
{
  constructor(
    private readonly convex: ConvexLike,
    private readonly options: ConvexControlPlaneOptions = {},
  ) {}

  // -- IWorkspaceStore -------------------------------------------------------

  createWorkspace(input: CreateWorkspaceInput): MeshResult<CreateWorkspaceOutput> {
    return call<{ workspace: WorkspaceRecord; device: unknown }, CreateWorkspaceOutput>(
      this.convex.mutation(api.workspaces.create, {
        workspaceHash: input.workspaceHash,
        name: input.name,
        device: defined({ ...input.device }),
        tokenHash: input.tokenHash,
      }),
      (data) => {
        const device = parseDevice(data.device);
        return device === null ? null : { workspace: data.workspace, device };
      },
      "workspace",
    );
  }

  getWorkspace(auth: DeviceAuth): MeshResult<WorkspaceRecord> {
    return call(this.convex.query(api.workspaces.get, authArgs(auth)), undefined, "workspace");
  }

  listDevices(auth: DeviceAuth): MeshResult<Device[]> {
    return call<unknown[], Device[]>(
      this.convex.query(api.devices.list, authArgs(auth)),
      (rows) => {
        const devices = rows.map(parseDevice);
        return devices.every((device) => device !== null) ? (devices as Device[]) : null;
      },
      "device list",
    );
  }

  revokeDevice(auth: DeviceAuth, deviceId: string): MeshResult<void> {
    return call<null, void>(
      this.convex.mutation(api.devices.revoke, { ...authArgs(auth), deviceId }),
      () => undefined,
    );
  }

  async rotateWorkspaceKey(
    auth: DeviceAuth,
    sealedKeys: readonly SealedKeyForDevice[],
  ): MeshResult<{ keyVersion: number }> {
    const workspace = await this.getWorkspace(auth);
    if (workspace.error) return { data: null, error: workspace.error };
    return call(
      this.convex.mutation(api.devices.updateKeyVersion, {
        ...authArgs(auth),
        keyVersion: workspace.data.keyVersion + 1,
        sealedKeys: sealedKeys
          .filter((entry) => entry.deviceId !== this.options.selfDeviceId)
          .map((entry) => ({
            deviceId: entry.deviceId,
            encryptedWorkspaceKey: entry.encryptedWorkspaceKey,
          })),
      }),
      undefined,
      "rotation result",
    );
  }

  // -- Key pickup after a rotation (not part of the use-case ports) ----------

  /** The caller's own re-sealed `workspaceKey`, or `null` when none is waiting. */
  async getPendingWorkspaceKey(
    auth: DeviceAuth,
  ): MeshResult<{ keyVersion: number; encryptedWorkspaceKey: string } | null> {
    const envelope = (await this.convex.query(api.devices.getMyEncryptedKey, authArgs(auth))) as {
      data: { keyVersion: number; encryptedWorkspaceKey: string } | null;
      error: ApiErrorLike | null;
    };
    return envelope.error === null
      ? { data: envelope.data, error: null }
      : { data: null, error: toMeshError(envelope.error) };
  }

  /** Tells the control plane this device now holds `keyVersion`; clears its pending sealed key. */
  acknowledgeKeyVersion(auth: DeviceAuth, keyVersion: number): MeshResult<{ keyVersion: number }> {
    return call(
      this.convex.mutation(api.devices.updateKeyVersion, { ...authArgs(auth), keyVersion }),
      undefined,
      "acknowledgement",
    );
  }

  // -- IPairingPort ----------------------------------------------------------

  open(auth: DeviceAuth, input: OpenPairingInput): MeshResult<OpenedPairing> {
    return call(
      this.convex.mutation(api.pairingSessions.open, {
        ...authArgs(auth),
        codeHash: input.codeHash,
      }),
      undefined,
      "pairing session",
    );
  }

  submitRequest(input: SubmitPairingRequestInput): MeshResult<SubmittedPairingRequest> {
    return call<unknown, SubmittedPairingRequest>(
      this.convex.mutation(api.pairingSessions.submitRequest, {
        codeHash: input.codeHash,
        device: defined({ ...input.device }),
      }),
      (data) => {
        const parsed = SubmittedRequestSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "pairing request",
    );
  }

  getPending(
    auth: DeviceAuth,
    sessionId: string,
  ): MeshResult<{ status: PairingStatus; pendingDevice: PendingDevice | null }> {
    return call<
      { status: string; pendingDevice: unknown },
      { status: PairingStatus; pendingDevice: PendingDevice | null }
    >(
      this.convex.query(api.pairingSessions.getPending, { ...authArgs(auth), sessionId }),
      (data) => {
        const status = PairingStatusSchema.safeParse(data.status);
        if (!status.success) return null;
        if (data.pendingDevice === null) return { status: status.data, pendingDevice: null };
        const pending = PendingDeviceSchema.safeParse(data.pendingDevice);
        return pending.success ? { status: status.data, pendingDevice: pending.data } : null;
      },
      "pending device",
    );
  }

  approve(auth: DeviceAuth, input: ApprovePairingInput): MeshResult<{ deviceId: string }> {
    return call<unknown, { deviceId: string }>(
      this.convex.mutation(api.pairingSessions.approve, { ...authArgs(auth), ...input }),
      (data) => {
        const parsed = ApprovedSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "approval",
    );
  }

  cancel(auth: DeviceAuth, sessionId: string): MeshResult<void> {
    return call<null, void>(
      this.convex.mutation(api.pairingSessions.cancel, { ...authArgs(auth), sessionId }),
      () => undefined,
    );
  }

  getSession(sessionId: string, codeHash: string): MeshResult<PairingSessionView> {
    return call(
      this.convex.query(api.pairingSessions.getSession, { sessionId, codeHash }),
      undefined,
      "pairing session",
    );
  }

  ackClaim(sessionId: string, codeHash: string): MeshResult<void> {
    return call<null, void>(
      this.convex.mutation(api.pairingSessions.ackClaim, { sessionId, codeHash }),
      () => undefined,
    );
  }

  // -- IInboxPort ------------------------------------------------------------

  send(auth: DeviceAuth, input: SendInboxItemInput): MeshResult<SentInboxItem> {
    return call<unknown, SentInboxItem>(
      this.convex.mutation(
        api.inboxItems.send,
        defined({
          ...authArgs(auth),
          itemId: input.itemId,
          ciphertext: input.ciphertext,
          nonce: input.nonce,
          keyVersion: input.keyVersion,
          kind: input.kind,
          sourceDeviceId: input.sourceDeviceId,
          expiresAt: input.expiresAt,
        }),
      ),
      (data) => {
        const parsed = SentItemSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "inbox item",
    );
  }

  list(auth: DeviceAuth, input: ListInboxItemsInput = {}): MeshResult<InboxPage> {
    return call<unknown, InboxPage>(
      this.convex.query(
        api.inboxItems.list,
        defined({ ...authArgs(auth), cursor: input.cursor, limit: input.limit }),
      ),
      (data) => {
        const page = InboxPageSchema.safeParse(data);
        if (!page.success) return null;
        const items: InboxItemRecord[] = [];
        for (const raw of page.data.items) {
          const item = InboxItemRecordSchema.safeParse(raw);
          if (!item.success) return null;
          items.push(item.data);
        }
        return { items, nextCursor: page.data.nextCursor };
      },
      "inbox page",
    );
  }

  togglePin(auth: DeviceAuth, itemId: string): MeshResult<void> {
    return call<unknown, void>(
      this.convex.mutation(api.inboxItems.togglePin, { ...authArgs(auth), itemId }),
      () => undefined,
    );
  }

  remove(auth: DeviceAuth, itemId: string): MeshResult<void> {
    return call<null, void>(
      this.convex.mutation(api.inboxItems.remove, { ...authArgs(auth), itemId }),
      () => undefined,
    );
  }

  // -- ITelemetryPort --------------------------------------------------------

  /**
   * The domain snapshot says `gpu: { available, utilPct? }`; `devices.updateTelemetry`
   * says the mere presence of `gpu` means available. So `gpu` is sent only when available.
   */
  updateTelemetry(auth: DeviceAuth, telemetry: TelemetrySnapshot): MeshResult<void> {
    return call<unknown, void>(
      this.convex.mutation(api.devices.updateTelemetry, {
        ...authArgs(auth),
        telemetry: defined({
          cpuPct: telemetry.cpuPct,
          memPct: telemetry.memPct,
          gpu:
            telemetry.gpu?.available === true
              ? defined({ utilPct: telemetry.gpu.utilPct })
              : undefined,
          tailscaleHost: telemetry.tailscaleHost,
          activeRuns: telemetry.activeRuns,
        }),
      }),
      () => undefined,
    );
  }

  // -- IActionPort -----------------------------------------------------------

  upsertFromHost(auth: DeviceAuth, input: UpsertActionFromHostInput): MeshResult<ActionRecord> {
    return call<unknown, ActionRecord>(
      this.convex.mutation(api.actions.upsertFromHost, {
        ...authArgs(auth),
        definition: stripUndefined(input.definition),
        versionHash: input.versionHash,
      }),
      parseAction,
      "action",
    );
  }

  proposeRemoteEdit(auth: DeviceAuth, input: ProposeRemoteEditInput): MeshResult<ActionRecord> {
    return call<unknown, ActionRecord>(
      this.convex.mutation(
        api.actions.proposeRemoteEdit,
        defined({
          ...authArgs(auth),
          actionId: input.actionId,
          targetDeviceId: input.targetDeviceId,
          definition: stripUndefined(input.definition),
          versionHash: input.versionHash,
          proposerSignature: input.proposerSignature,
          proposedAt: input.proposedAt,
        }),
      ),
      parseAction,
      "action",
    );
  }

  setApprovalStatus(auth: DeviceAuth, input: SetActionApprovalInput): MeshResult<ActionRecord> {
    return call<unknown, ActionRecord>(
      this.convex.mutation(api.actions.setApprovalStatus, { ...authArgs(auth), ...input }),
      parseAction,
      "action",
    );
  }

  /** Rows that do not parse (a tampered or corrupt entry) are left out: they can be neither approved nor run. */
  listActions(auth: DeviceAuth, input: ListActionsInput = {}): MeshResult<ActionRecord[]> {
    return call<unknown[], ActionRecord[]>(
      this.convex.query(api.actions.list, defined({ ...authArgs(auth), ...input })),
      (rows) => rows.map(parseAction).filter((row): row is ActionRecord => row !== null),
      "action list",
    );
  }

  removeAction(auth: DeviceAuth, actionId: string): MeshResult<void> {
    return call<null, void>(
      this.convex.mutation(api.actions.remove, { ...authArgs(auth), actionId }),
      () => undefined,
    );
  }

  triggerRun(auth: DeviceAuth, input: TriggerRunInput): MeshResult<TriggeredRun> {
    return call<unknown, TriggeredRun>(
      this.convex.mutation(api.actionRuns.trigger, { tokenHash: auth.tokenHash, ...input }),
      (data) => {
        const parsed = TriggeredRunSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "queued run",
    );
  }

  claimRun(auth: DeviceAuth, input: ClaimRunInput): MeshResult<ActionRun> {
    return call<unknown, ActionRun>(
      this.convex.mutation(api.actionRuns.claim, { ...authArgs(auth), runId: input.runId }),
      parseRun,
      "run",
    );
  }

  completeRun(auth: DeviceAuth, input: CompleteRunInput): MeshResult<ActionRun> {
    return call<unknown, ActionRun>(
      this.convex.mutation(api.actionRuns.complete, defined({ ...authArgs(auth), ...input })),
      parseRun,
      "run",
    );
  }

  listRuns(auth: DeviceAuth, input: ListRunsInput = {}): MeshResult<ActionRunPage> {
    return call<{ runs: unknown[]; nextCursor?: string }, ActionRunPage>(
      this.convex.query(api.actionRuns.listRecent, defined({ ...authArgs(auth), ...input })),
      (page) => ({
        runs: page.runs.map(parseRun).filter((run): run is ActionRun => run !== null),
        nextCursor: page.nextCursor,
      }),
      "run page",
    );
  }

  // -- IRunStreamPort --------------------------------------------------------

  /**
   * The runner's queue, row by row and unparsed: a row that fails validation must
   * still reach the runner so it can be rejected instead of blocking the queue.
   * Uses the live WebSocket subscription when the client has one, else polls.
   */
  subscribeQueuedRunRows(
    auth: DeviceAuth,
    input: { readonly targetDeviceId: string },
    handlers: RawRunRowHandlers,
  ): Unsubscribe {
    const args = { ...authArgs(auth), targetDeviceId: input.targetDeviceId };
    const deliver = (value: unknown) => {
      const envelope = value as {
        data: unknown[] | null;
        error: ApiErrorLike | null;
      } | null;
      if (envelope === null || typeof envelope !== "object" || !("error" in envelope)) {
        return handlers.onError(malformed("run queue"));
      }
      if (envelope.error !== null) return handlers.onError(toMeshError(envelope.error));
      if (!Array.isArray(envelope.data)) return handlers.onError(malformed("run queue"));
      handlers.onRows(envelope.data);
    };
    const onFailure = (error: unknown) =>
      handlers.onError(
        toMeshError({
          code: "INVALID_ARGUMENT",
          message: error instanceof Error ? error.message : "The run queue is unreachable.",
        }),
      );

    if (this.convex.onUpdate !== undefined) {
      return this.convex.onUpdate(api.actionRuns.listQueuedForTarget, args, deliver, onFailure);
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const intervalMs = this.options.pollIntervalMs ?? 2_000;
    const poll = async (): Promise<void> => {
      if (stopped) return;
      try {
        deliver(await this.convex.query(api.actionRuns.listQueuedForTarget, args));
      } catch (error) {
        onFailure(error);
      }
      if (!stopped) timer = setTimeout(() => void poll(), intervalMs);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }

  subscribeQueuedRuns(
    auth: DeviceAuth,
    input: { readonly targetDeviceId: string },
    handlers: RunStreamHandlers,
  ): Unsubscribe {
    return this.subscribeQueuedRunRows(auth, input, {
      onRows: (rows) =>
        handlers.onRuns(rows.map(parseRun).filter((run): run is ActionRun => run !== null)),
      onError: (error) => handlers.onError?.(error),
    });
  }

  subscribeRecentRuns(
    auth: DeviceAuth,
    input: { readonly targetDeviceId?: string | undefined; readonly limit?: number | undefined },
    handlers: RunStreamHandlers,
  ): Unsubscribe {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const intervalMs = this.options.pollIntervalMs ?? 2_000;
    const poll = async (): Promise<void> => {
      if (stopped) return;
      try {
        const page = await this.listRuns(auth, input);
        if (page.error) handlers.onError?.(page.error);
        else handlers.onRuns(page.data.runs);
      } catch (error) {
        handlers.onError?.(
          toMeshError({
            code: "INVALID_ARGUMENT",
            message: error instanceof Error ? error.message : "The run list is unreachable.",
          }),
        );
      }
      if (!stopped) timer = setTimeout(() => void poll(), intervalMs);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }

  // -- Presence and status (not part of the use-case ports) ------------------

  /** Keepalive for one session; resolves to the token that {@link disconnectPresence} needs. */
  heartbeat(
    auth: DeviceAuth,
    sessionId: string,
    intervalMs: number,
  ): MeshResult<{ sessionToken: string }> {
    return call<unknown, { sessionToken: string }>(
      this.convex.mutation(api.presence.heartbeat, {
        ...authArgs(auth),
        sessionId,
        interval: intervalMs,
      }),
      (data) => {
        const parsed = SessionTokenSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "heartbeat",
    );
  }

  disconnectPresence(auth: DeviceAuth, sessionToken: string): MeshResult<void> {
    return call<null, void>(
      this.convex.mutation(api.presence.disconnect, { ...authArgs(auth), sessionToken }),
      () => undefined,
    );
  }

  listPresence(auth: DeviceAuth): MeshResult<PresenceEntry[]> {
    return call<unknown[], PresenceEntry[]>(
      this.convex.query(api.presence.list, authArgs(auth)),
      (rows) => {
        const entries = rows.map((row) => PresenceEntrySchema.safeParse(row));
        return entries.every((entry) => entry.success)
          ? entries.map((entry) => (entry as { data: PresenceEntry }).data)
          : null;
      },
      "presence list",
    );
  }

  /** Last stored telemetry per device id (`Device` itself does not carry it). */
  listTelemetry(auth: DeviceAuth): MeshResult<Record<string, StoredTelemetry>> {
    return call<unknown[], Record<string, StoredTelemetry>>(
      this.convex.query(api.devices.list, authArgs(auth)),
      (rows) => {
        const byDevice: Record<string, StoredTelemetry> = {};
        for (const row of rows) {
          const parsed = DeviceTelemetryViewSchema.safeParse(row);
          if (!parsed.success) return null;
          if (parsed.data.telemetry !== undefined) byDevice[parsed.data.id] = parsed.data.telemetry;
        }
        return byDevice;
      },
      "device list",
    );
  }

  // -- Data-plane directory (sessions and previews; metadata pointers only) --

  /** Replaces this device's whole session directory with `sessions`. */
  replaceSessions(
    auth: DeviceAuth,
    sessions: readonly SessionPointer[],
  ): MeshResult<{ count: number; removed: number }> {
    return call(
      this.convex.mutation(api.sessions.replaceForDevice, {
        ...authArgs(auth),
        sessions: sessions.map((s) => ({ ...s })),
      }),
      (data) => {
        const parsed = CountsSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "session snapshot result",
    );
  }

  /** Removes every session row of this device (daemon shutdown). Idempotent. */
  clearSessions(auth: DeviceAuth): MeshResult<{ removed: number }> {
    return call(
      this.convex.mutation(api.sessions.clearForDevice, authArgs(auth)),
      (data) => {
        const parsed = RemovedSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "session clear result",
    );
  }

  listSessions(
    auth: DeviceAuth,
    options: { readonly deviceId?: string | undefined; readonly includeStale?: boolean } = {},
  ): MeshResult<SessionRow[]> {
    return call<unknown[], SessionRow[]>(
      this.convex.query(api.sessions.list, {
        ...authArgs(auth),
        ...defined({ deviceId: options.deviceId, includeStale: options.includeStale }),
      }),
      (rows) => {
        const parsed = rows.map((row) => SessionRowSchema.safeParse(row));
        return parsed.every((row) => row.success)
          ? parsed.map((row) => (row as { data: SessionRow }).data)
          : null;
      },
      "session list",
    );
  }

  upsertPreview(auth: DeviceAuth, preview: PreviewPointer): MeshResult<PreviewRow> {
    return call(
      this.convex.mutation(api.previews.upsert, {
        ...authArgs(auth),
        preview: defined({ ...preview }),
      }),
      (data) => {
        const parsed = PreviewRowSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "preview",
    );
  }

  deactivatePreview(auth: DeviceAuth, localPort: number): MeshResult<PreviewRow> {
    return call(
      this.convex.mutation(api.previews.deactivate, { ...authArgs(auth), localPort }),
      (data) => {
        const parsed = PreviewRowSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "preview",
    );
  }

  replacePreviews(
    auth: DeviceAuth,
    previews: readonly PreviewPointer[],
  ): MeshResult<{ count: number; removed: number }> {
    return call(
      this.convex.mutation(api.previews.replaceForDevice, {
        ...authArgs(auth),
        previews: previews.map((p) => defined({ ...p })),
      }),
      (data) => {
        const parsed = CountsSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "preview snapshot result",
    );
  }

  clearPreviews(auth: DeviceAuth): MeshResult<{ removed: number }> {
    return call(
      this.convex.mutation(api.previews.clearForDevice, authArgs(auth)),
      (data) => {
        const parsed = RemovedSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "preview clear result",
    );
  }

  listPreviews(
    auth: DeviceAuth,
    options: {
      readonly deviceId?: string | undefined;
      readonly includeStale?: boolean;
      readonly includeInactive?: boolean;
    } = {},
  ): MeshResult<PreviewRow[]> {
    return call<unknown[], PreviewRow[]>(
      this.convex.query(api.previews.list, {
        ...authArgs(auth),
        ...defined({
          deviceId: options.deviceId,
          includeStale: options.includeStale,
          includeInactive: options.includeInactive,
        }),
      }),
      (rows) => {
        const parsed = rows.map((row) => PreviewRowSchema.safeParse(row));
        return parsed.every((row) => row.success)
          ? parsed.map((row) => (row as { data: PreviewRow }).data)
          : null;
      },
      "preview list",
    );
  }
}
