import { makeFunctionReference } from "convex/server";
import type { MeshError } from "@dev-mesh/domain/errors";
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
  SealedKeyForDevice,
  SendInboxItemInput,
  SentInboxItem,
  SetActionApprovalInput,
  SubmitPairingRequestInput,
  SubmittedPairingRequest,
  TriggerRunInput,
  TriggeredRun,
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
} from "@dev-mesh/domain/schemas";
import { z } from "zod";
import { toMeshError } from "../web-keystore/portAdapters";

type QueryRef = ReturnType<typeof makeFunctionReference<"query">>;
type MutationRef = ReturnType<typeof makeFunctionReference<"mutation">>;
type Args = Record<string, unknown>;

/**
 * The surface of a Convex client the adapter needs. `ConvexClient` and
 * `ConvexHttpClient` both satisfy `query` and `mutation`; only the websocket
 * `ConvexClient` can also `watch` (its `onUpdate`), which the live views use.
 */
export interface ConvexLike {
  query(ref: QueryRef, args: Args): Promise<unknown>;
  mutation(ref: MutationRef, args: Args): Promise<unknown>;
  watch?(
    ref: QueryRef,
    args: Args,
    onNext: (value: unknown) => void,
    onError: (error: Error) => void,
  ): () => void;
}

const query = (name: string) => makeFunctionReference<"query">(name);
const mutation = (name: string) => makeFunctionReference<"mutation">(name);

/**
 * The public functions of `@dev-mesh/convex-api`, addressed by name so the web
 * app does not depend on the backend package (same approach as the CLI).
 */
export const api = {
  workspaces: { create: mutation("workspaces:create"), get: query("workspaces:get") },
  devices: {
    list: query("devices:list"),
    revoke: mutation("devices:revoke"),
    updateKeyVersion: mutation("devices:updateKeyVersion"),
    getMyEncryptedKey: query("devices:getMyEncryptedKey"),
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
    listRecent: query("actionRuns:listRecent"),
  },
  sessions: { list: query("sessions:list") },
  previews: { list: query("previews:list") },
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

// -- Response shapes the adapter validates before trusting ------------------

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
const SessionTokenSchema = z.object({ sessionToken: z.string().min(1) });
const PendingKeySchema = z
  .object({ keyVersion: z.number(), encryptedWorkspaceKey: z.string().min(1) })
  .nullable();
const PresenceEntrySchema = z.object({
  deviceId: z.string().min(1),
  online: z.boolean(),
  lastDisconnected: z.number(),
});
const StoredTelemetrySchema = z.object({
  cpuPct: z.number(),
  memPct: z.number(),
  gpuAvailable: z.boolean(),
  gpuUtilPct: z.number().optional(),
  activeRuns: z.number(),
  updatedAt: z.number(),
});
const WorkspaceSchema = z.object({
  id: z.string().min(1),
  workspaceHash: z.string(),
  name: z.string(),
  keyVersion: z.number(),
  createdAt: z.number(),
});

const TriggeredRunSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  status: z.literal("queued"),
});
const RunPageSchema = z.object({
  runs: z.array(z.unknown()),
  nextCursor: z.string().optional(),
});

/** Where a directory row's endpoint lives: Route 1 (Tailscale Serve) or Route 2 (E2EE relay). */
export const DirectoryTransportSchema = z.enum(["tailscale_serve", "e2ee_relay"]);
export type DirectoryTransport = z.infer<typeof DirectoryTransportSchema>;

/**
 * One row of the tmux session directory (`sessions.list`): a POINTER to a
 * session, never terminal data. The endpoint is untrusted until
 * `views/sessions` validates it again.
 */
export const DirectorySessionSchema = z.object({
  id: z.string().min(1),
  deviceId: z.string().min(1),
  tmuxName: z.string().min(1),
  windows: z.number(),
  attachedClients: z.number(),
  transport: DirectoryTransportSchema,
  endpointUrl: z.string(),
  updatedAt: z.number(),
});
export type DirectorySession = z.infer<typeof DirectorySessionSchema>;

/** One exposed web preview (`previews.list`); `label` and `projectTag` are untrusted text. */
export const DirectoryPreviewSchema = z.object({
  id: z.string().min(1),
  deviceId: z.string().min(1),
  localPort: z.number().int(),
  label: z.string(),
  projectTag: z.string().optional(),
  transport: DirectoryTransportSchema,
  httpsUrl: z.string(),
  active: z.boolean(),
  updatedAt: z.number(),
});
export type DirectoryPreview = z.infer<typeof DirectoryPreviewSchema>;

type PendingKey = z.infer<typeof PendingKeySchema>;

/** Presence of one device, as `presence.list` reports it. */
export type PresenceEntry = z.infer<typeof PresenceEntrySchema>;
/** The last telemetry snapshot a device stored, as `devices.list` reports it. */
export type StoredTelemetry = z.infer<typeof StoredTelemetrySchema>;
/** A device with the telemetry its host last reported (absent for a guest or a silent host). */
export interface DeviceWithTelemetry {
  readonly device: Device;
  readonly telemetry?: StoredTelemetry | undefined;
}
export interface PendingJoinSnapshot {
  readonly status: PairingStatus;
  readonly pendingDevice: PendingDevice | null;
}

export type Unsubscribe = () => void;
export type Listener<T> = (
  result: { data: T; error: null } | { data: null; error: MeshError },
) => void;

type ApiErrorLike = { readonly code: string; readonly message: string };
type Decoded<T> = { data: T; error: null } | { data: null; error: MeshError };

const malformed = (what: string): MeshError =>
  toMeshError("INVALID_ARGUMENT", `Unexpected ${what} from the control plane.`);

const networkError = (error: unknown): MeshError =>
  toMeshError(
    "INVALID_ARGUMENT",
    error instanceof Error ? `Network error: ${error.message}` : "Network error.",
  );

/** Drops `undefined` fields: Convex rejects them in arguments. */
function defined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Unwraps the `{ data, error }` envelope every `convex-api` function returns.
 * A payload that fails `parse` is reported as malformed, never trusted.
 */
export function decodeEnvelope<T>(
  envelope: unknown,
  parse: (data: unknown) => T | null,
  what: string,
): Decoded<T> {
  if (envelope === null || typeof envelope !== "object" || !("error" in envelope)) {
    return { data: null, error: malformed(what) };
  }
  const { data, error } = envelope as { data: unknown; error: ApiErrorLike | null };
  if (error !== null) return { data: null, error: toMeshError(error.code, error.message) };
  const parsed = parse(data);
  return parsed === null ? { data: null, error: malformed(what) } : { data: parsed, error: null };
}

const passthrough = <T>(data: unknown) => data as T;
const nothing = () => undefined as void;

const authArgs = (auth: DeviceAuth) => ({
  workspaceId: auth.workspaceId,
  tokenHash: auth.tokenHash,
});

function parseDevices(rows: unknown): DeviceWithTelemetry[] | null {
  if (!Array.isArray(rows)) return null;
  const out: DeviceWithTelemetry[] = [];
  for (const row of rows) {
    const device = DeviceSchema.safeParse(row);
    if (!device.success) return null;
    const rawTelemetry = (row as { telemetry?: unknown }).telemetry;
    const telemetry =
      rawTelemetry === undefined ? undefined : StoredTelemetrySchema.safeParse(rawTelemetry);
    if (telemetry !== undefined && !telemetry.success) return null;
    out.push({ device: device.data, ...(telemetry ? { telemetry: telemetry.data } : {}) });
  }
  return out;
}

function parsePresence(rows: unknown): PresenceEntry[] | null {
  const parsed = z.array(PresenceEntrySchema).safeParse(rows);
  return parsed.success ? parsed.data : null;
}

function parseInboxPage(data: unknown): InboxPage | null {
  const page = InboxPageSchema.safeParse(data);
  if (!page.success) return null;
  const items: InboxItemRecord[] = [];
  for (const raw of page.data.items) {
    const item = InboxItemRecordSchema.safeParse(raw);
    if (!item.success) return null;
    items.push(item.data);
  }
  return { items, nextCursor: page.data.nextCursor };
}

/**
 * A catalog row that fails the domain schema is dropped, never shown or run: a
 * malformed or tampered row must not blank the whole Actions screen, and it is
 * not trustworthy enough to sign a run for.
 */
function parseActions(rows: unknown): ActionRecord[] | null {
  if (!Array.isArray(rows)) return null;
  const out: ActionRecord[] = [];
  for (const row of rows) {
    const action = ActionRecordSchema.safeParse(row);
    if (action.success) out.push(action.data);
  }
  return out;
}

/** A directory row that fails its schema is dropped: one bad row must not blank the screen. */
function parseDirectoryRows<T>(schema: z.ZodType<T>) {
  return (rows: unknown): T[] | null => {
    if (!Array.isArray(rows)) return null;
    const out: T[] = [];
    for (const row of rows) {
      const parsed = schema.safeParse(row);
      if (parsed.success) out.push(parsed.data);
    }
    return out;
  };
}
const parseSessions = parseDirectoryRows(DirectorySessionSchema);
const parsePreviews = parseDirectoryRows(DirectoryPreviewSchema);

function parseAction(data: unknown): ActionRecord | null {
  const action = ActionRecordSchema.safeParse(data);
  return action.success ? action.data : null;
}

function parseRun(data: unknown): ActionRun | null {
  const run = ActionRunSchema.safeParse(data);
  return run.success ? run.data : null;
}

function parseRunPage(data: unknown): ActionRunPage | null {
  const page = RunPageSchema.safeParse(data);
  if (!page.success) return null;
  const runs: ActionRun[] = [];
  for (const raw of page.data.runs) {
    const run = ActionRunSchema.safeParse(raw);
    if (run.success) runs.push(run.data);
  }
  return { runs, nextCursor: page.data.nextCursor };
}

/** Deep copy without `undefined` fields: Convex rejects them anywhere in arguments. */
function stripUndefined<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function parsePending(data: unknown): PendingJoinSnapshot | null {
  const record = data as { status?: unknown; pendingDevice?: unknown } | null;
  if (record === null || typeof record !== "object") return null;
  const status = PairingStatusSchema.safeParse(record.status);
  if (!status.success) return null;
  if (record.pendingDevice === null || record.pendingDevice === undefined) {
    return { status: status.data, pendingDevice: null };
  }
  const pending = PendingDeviceSchema.safeParse(record.pendingDevice);
  return pending.success ? { status: status.data, pendingDevice: pending.data } : null;
}

export interface WebControlPlaneOptions {
  /**
   * The calling device. `convex-api` seals a rotation to "every OTHER active
   * device", while the use case also seals to the caller, so the caller's own
   * entry is dropped before sending.
   */
  readonly selfDeviceId?: string | undefined;
  /**
   * Called with every `UNAUTHORIZED` or `DEVICE_REVOKED` a request or a live
   * subscription returns, so the session can drop credentials the control plane
   * no longer accepts. The adapter only reports; the session decides.
   */
  readonly onAuthFailure?: ((error: MeshError) => void) | undefined;
}

/**
 * The control plane as the browser sees it: the domain ports the application
 * use cases depend on, plus the live subscriptions the views render from.
 * Contains no business rules; it translates arguments and envelopes only.
 */
export interface WebControlPlane extends IWorkspaceStore, IPairingPort, IInboxPort, IActionPort {
  getPendingWorkspaceKey(
    auth: DeviceAuth,
  ): MeshResult<{ keyVersion: number; encryptedWorkspaceKey: string } | null>;
  acknowledgeKeyVersion(auth: DeviceAuth, keyVersion: number): MeshResult<{ keyVersion: number }>;
  heartbeat(
    auth: DeviceAuth,
    sessionId: string,
    intervalMs: number,
  ): MeshResult<{ sessionToken: string }>;
  disconnectPresence(auth: DeviceAuth, sessionToken: string): MeshResult<void>;
  watchDevices(auth: DeviceAuth, listener: Listener<DeviceWithTelemetry[]>): Unsubscribe;
  watchPresence(auth: DeviceAuth, listener: Listener<PresenceEntry[]>): Unsubscribe;
  watchInbox(
    auth: DeviceAuth,
    input: ListInboxItemsInput,
    listener: Listener<InboxPage>,
  ): Unsubscribe;
  watchPending(
    auth: DeviceAuth,
    sessionId: string,
    listener: Listener<PendingJoinSnapshot>,
  ): Unsubscribe;
  /** The workspace's action catalog, live (approval status changes appear as hosts approve). */
  watchActions(auth: DeviceAuth, listener: Listener<ActionRecord[]>): Unsubscribe;
  /**
   * The tmux session directory, live. A Convex live query does not re-run as time
   * passes, so rows that went stale since the last update are still delivered:
   * the view filters them again against a ticking clock.
   */
  watchSessions(auth: DeviceAuth, listener: Listener<DirectorySession[]>): Unsubscribe;
  /** The web preview directory (active previews only), live. Same staleness rule as sessions. */
  watchPreviews(auth: DeviceAuth, listener: Listener<DirectoryPreview[]>): Unsubscribe;
  listSessions(auth: DeviceAuth): MeshResult<DirectorySession[]>;
  listPreviews(auth: DeviceAuth): MeshResult<DirectoryPreview[]>;
  /** The newest runs of the workspace (`actionRuns.listRecent`), live; newest first. */
  watchRecentRuns(
    auth: DeviceAuth,
    input: ListRunsInput,
    listener: Listener<ActionRunPage>,
  ): Unsubscribe;
}

export function createWebControlPlane(
  convex: ConvexLike,
  options: WebControlPlaneOptions = {},
): WebControlPlane {
  function observe<T>(decoded: Decoded<T>): Decoded<T> {
    const code = decoded.error?.code;
    if (code === "UNAUTHORIZED" || code === "DEVICE_REVOKED") {
      try {
        options.onAuthFailure?.(decoded.error as MeshError);
      } catch {
        // A failing observer must never change the result the caller sees.
      }
    }
    return decoded;
  }

  /** One request, one `Result`; a transport failure is a `Result` error too. */
  async function call<T>(
    request: () => Promise<unknown>,
    parse: (data: unknown) => T | null,
    what: string,
  ): MeshResult<T> {
    try {
      return observe(decodeEnvelope(await request(), parse, what));
    } catch (error) {
      return { data: null, error: networkError(error) };
    }
  }

  function watch<T>(
    ref: QueryRef,
    args: Args,
    parse: (data: unknown) => T | null,
    what: string,
    listener: Listener<T>,
  ): Unsubscribe {
    if (convex.watch === undefined) {
      listener({ data: null, error: networkError(new Error("live updates are unavailable")) });
      return () => undefined;
    }
    return convex.watch(
      ref,
      args,
      (value) => listener(observe(decodeEnvelope(value, parse, what))),
      (error) => listener({ data: null, error: networkError(error) }),
    );
  }

  const getWorkspace = (auth: DeviceAuth) =>
    call<WorkspaceRecord>(
      () => convex.query(api.workspaces.get, authArgs(auth)),
      (data) => {
        const parsed = WorkspaceSchema.safeParse(data);
        return parsed.success ? parsed.data : null;
      },
      "workspace",
    );

  return {
    // -- IWorkspaceStore ------------------------------------------------------
    createWorkspace: (input: CreateWorkspaceInput) =>
      call<CreateWorkspaceOutput>(
        () =>
          convex.mutation(api.workspaces.create, {
            workspaceHash: input.workspaceHash,
            name: input.name,
            device: defined({ ...input.device }),
            tokenHash: input.tokenHash,
          }),
        (data) => {
          const record = data as { workspace?: WorkspaceRecord; device?: unknown } | null;
          const workspace = WorkspaceSchema.safeParse(record?.workspace);
          const device = DeviceSchema.safeParse(record?.device);
          return workspace.success && device.success
            ? { workspace: workspace.data, device: device.data }
            : null;
        },
        "workspace",
      ),

    getWorkspace,

    listDevices: (auth) =>
      call<Device[]>(
        () => convex.query(api.devices.list, authArgs(auth)),
        (data) => parseDevices(data)?.map((entry) => entry.device) ?? null,
        "device list",
      ),

    revokeDevice: (auth, deviceId) =>
      call<void>(
        () => convex.mutation(api.devices.revoke, { ...authArgs(auth), deviceId }),
        nothing,
        "revoke response",
      ),

    async rotateWorkspaceKey(auth, sealedKeys: readonly SealedKeyForDevice[]) {
      const workspace = await getWorkspace(auth);
      if (workspace.error) return { data: null, error: workspace.error };
      return call<{ keyVersion: number }>(
        () =>
          convex.mutation(api.devices.updateKeyVersion, {
            ...authArgs(auth),
            keyVersion: workspace.data.keyVersion + 1,
            sealedKeys: sealedKeys
              .filter((entry) => entry.deviceId !== options.selfDeviceId)
              .map(({ deviceId, encryptedWorkspaceKey }) => ({ deviceId, encryptedWorkspaceKey })),
          }),
        (data) => {
          const parsed = z.object({ keyVersion: z.number() }).safeParse(data);
          return parsed.success ? parsed.data : null;
        },
        "rotation result",
      );
    },

    getPendingWorkspaceKey: (auth) =>
      call<{ value: PendingKey }>(
        () => convex.query(api.devices.getMyEncryptedKey, authArgs(auth)),
        (data) => {
          const parsed = PendingKeySchema.safeParse(data ?? null);
          return parsed.success ? { value: parsed.data } : null;
        },
        "pending key",
      ).then((result) =>
        result.error
          ? { data: null, error: result.error }
          : { data: result.data.value, error: null },
      ),

    acknowledgeKeyVersion: (auth, keyVersion) =>
      call<{ keyVersion: number }>(
        () => convex.mutation(api.devices.updateKeyVersion, { ...authArgs(auth), keyVersion }),
        (data) => {
          const parsed = z.object({ keyVersion: z.number() }).safeParse(data);
          return parsed.success ? parsed.data : null;
        },
        "acknowledgement",
      ),

    // -- IPairingPort ---------------------------------------------------------
    open: (auth, input: OpenPairingInput) =>
      call<OpenedPairing>(
        () =>
          convex.mutation(api.pairingSessions.open, {
            ...authArgs(auth),
            codeHash: input.codeHash,
          }),
        (data) => {
          const parsed = z
            .object({ sessionId: z.string().min(1), expiresAt: z.number() })
            .safeParse(data);
          return parsed.success ? parsed.data : null;
        },
        "pairing session",
      ),

    submitRequest: (input: SubmitPairingRequestInput) =>
      call<SubmittedPairingRequest>(
        () =>
          convex.mutation(api.pairingSessions.submitRequest, {
            codeHash: input.codeHash,
            device: defined({ ...input.device }),
          }),
        (data) => {
          const parsed = SubmittedRequestSchema.safeParse(data);
          return parsed.success ? parsed.data : null;
        },
        "pairing request",
      ),

    getPending: (auth, sessionId) =>
      call<PendingJoinSnapshot>(
        () => convex.query(api.pairingSessions.getPending, { ...authArgs(auth), sessionId }),
        parsePending,
        "pending device",
      ),

    approve: (auth, input: ApprovePairingInput) =>
      call<{ deviceId: string }>(
        () => convex.mutation(api.pairingSessions.approve, { ...authArgs(auth), ...input }),
        (data) => {
          const parsed = ApprovedSchema.safeParse(data);
          return parsed.success ? parsed.data : null;
        },
        "approval",
      ),

    cancel: (auth, sessionId) =>
      call<void>(
        () => convex.mutation(api.pairingSessions.cancel, { ...authArgs(auth), sessionId }),
        nothing,
        "cancel response",
      ),

    getSession: (sessionId, codeHash) =>
      call<PairingSessionView>(
        () => convex.query(api.pairingSessions.getSession, { sessionId, codeHash }),
        (data) => {
          const status = PairingStatusSchema.safeParse(
            (data as { status?: unknown } | null)?.status,
          );
          return status.success ? passthrough<PairingSessionView>(data) : null;
        },
        "pairing session",
      ),

    ackClaim: (sessionId, codeHash) =>
      call<void>(
        () => convex.mutation(api.pairingSessions.ackClaim, { sessionId, codeHash }),
        nothing,
        "claim acknowledgement",
      ),

    // -- IInboxPort -----------------------------------------------------------
    send: (auth, input: SendInboxItemInput) =>
      call<SentInboxItem>(
        () => convex.mutation(api.inboxItems.send, defined({ ...authArgs(auth), ...input })),
        (data) => {
          const parsed = SentItemSchema.safeParse(data);
          return parsed.success
            ? {
                id: parsed.data.id,
                ...(parsed.data.expiresAt !== undefined
                  ? { expiresAt: parsed.data.expiresAt }
                  : {}),
              }
            : null;
        },
        "send response",
      ),

    list: (auth, input: ListInboxItemsInput = {}) =>
      call<InboxPage>(
        () => convex.query(api.inboxItems.list, defined({ ...authArgs(auth), ...input })),
        parseInboxPage,
        "inbox page",
      ),

    togglePin: (auth, itemId) =>
      call<void>(
        () => convex.mutation(api.inboxItems.togglePin, { ...authArgs(auth), itemId }),
        nothing,
        "pin response",
      ),

    remove: (auth, itemId) =>
      call<void>(
        () => convex.mutation(api.inboxItems.remove, { ...authArgs(auth), itemId }),
        nothing,
        "remove response",
      ),

    // -- IActionPort ------------------------------------------------------------
    upsertFromHost: (auth, input: UpsertActionFromHostInput) =>
      call<ActionRecord>(
        () =>
          convex.mutation(api.actions.upsertFromHost, {
            ...authArgs(auth),
            definition: stripUndefined(input.definition),
            versionHash: input.versionHash,
          }),
        parseAction,
        "action",
      ),

    proposeRemoteEdit: (auth, input: ProposeRemoteEditInput) =>
      call<ActionRecord>(
        () =>
          convex.mutation(
            api.actions.proposeRemoteEdit,
            stripUndefined({
              ...authArgs(auth),
              ...(input.actionId !== undefined ? { actionId: input.actionId } : {}),
              targetDeviceId: input.targetDeviceId,
              definition: input.definition,
              versionHash: input.versionHash,
              ...(input.proposerSignature !== undefined
                ? { proposerSignature: input.proposerSignature }
                : {}),
              proposedAt: input.proposedAt,
            }),
          ),
        parseAction,
        "action",
      ),

    setApprovalStatus: (auth, input: SetActionApprovalInput) =>
      call<ActionRecord>(
        () => convex.mutation(api.actions.setApprovalStatus, { ...authArgs(auth), ...input }),
        parseAction,
        "action",
      ),

    listActions: (auth, input: ListActionsInput = {}) =>
      call<ActionRecord[]>(
        () => convex.query(api.actions.list, defined({ ...authArgs(auth), ...input })),
        parseActions,
        "action list",
      ),

    removeAction: (auth, actionId) =>
      call<void>(
        () => convex.mutation(api.actions.remove, { ...authArgs(auth), actionId }),
        nothing,
        "remove response",
      ),

    triggerRun: (auth, input: TriggerRunInput) =>
      call<TriggeredRun>(
        () =>
          convex.mutation(api.actionRuns.trigger, {
            ...input,
            tokenHash: auth.tokenHash,
          }),
        (data) => {
          const parsed = TriggeredRunSchema.safeParse(data);
          return parsed.success ? parsed.data : null;
        },
        "trigger response",
      ),

    claimRun: (auth, input: ClaimRunInput) =>
      call<ActionRun>(
        () => convex.mutation(api.actionRuns.claim, { ...authArgs(auth), runId: input.runId }),
        parseRun,
        "run",
      ),

    completeRun: (auth, input: CompleteRunInput) =>
      call<ActionRun>(
        () => convex.mutation(api.actionRuns.complete, defined({ ...authArgs(auth), ...input })),
        parseRun,
        "run",
      ),

    listRuns: (auth, input: ListRunsInput = {}) =>
      call<ActionRunPage>(
        () => convex.query(api.actionRuns.listRecent, defined({ ...authArgs(auth), ...input })),
        parseRunPage,
        "run page",
      ),

    // -- Presence ---------------------------------------------------------------
    heartbeat: (auth, sessionId, intervalMs) =>
      call<{ sessionToken: string }>(
        () =>
          convex.mutation(api.presence.heartbeat, {
            ...authArgs(auth),
            sessionId,
            interval: intervalMs,
          }),
        (data) => {
          const parsed = SessionTokenSchema.safeParse(data);
          return parsed.success ? parsed.data : null;
        },
        "heartbeat",
      ),

    disconnectPresence: (auth, sessionToken) =>
      call<void>(
        () => convex.mutation(api.presence.disconnect, { ...authArgs(auth), sessionToken }),
        nothing,
        "disconnect response",
      ),

    // -- Data-plane directory -------------------------------------------------------
    listSessions: (auth) =>
      call<DirectorySession[]>(
        () => convex.query(api.sessions.list, authArgs(auth)),
        parseSessions,
        "session list",
      ),
    listPreviews: (auth) =>
      call<DirectoryPreview[]>(
        () => convex.query(api.previews.list, authArgs(auth)),
        parsePreviews,
        "preview list",
      ),

    // -- Live subscriptions -------------------------------------------------------
    watchDevices: (auth, listener) =>
      watch(api.devices.list, authArgs(auth), parseDevices, "device list", listener),
    watchPresence: (auth, listener) =>
      watch(api.presence.list, authArgs(auth), parsePresence, "presence list", listener),
    watchInbox: (auth, input, listener) =>
      watch(
        api.inboxItems.list,
        defined({ ...authArgs(auth), ...input }),
        parseInboxPage,
        "inbox page",
        listener,
      ),
    watchSessions: (auth, listener) =>
      watch(api.sessions.list, authArgs(auth), parseSessions, "session list", listener),
    watchPreviews: (auth, listener) =>
      watch(api.previews.list, authArgs(auth), parsePreviews, "preview list", listener),
    watchActions: (auth, listener) =>
      watch(api.actions.list, authArgs(auth), parseActions, "action list", listener),
    watchRecentRuns: (auth, input, listener) =>
      watch(
        api.actionRuns.listRecent,
        defined({ ...authArgs(auth), ...input }),
        parseRunPage,
        "run page",
        listener,
      ),
    watchPending: (auth, sessionId, listener) =>
      watch(
        api.pairingSessions.getPending,
        { ...authArgs(auth), sessionId },
        parsePending,
        "pending device",
        listener,
      ),
  };
}
