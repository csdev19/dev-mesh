import { makeFunctionReference } from "convex/server";
import { createMeshError, isMeshErrorCode, type MeshError } from "@dev-mesh/domain/errors";
import type {
  ActionRunPage,
  DeviceAuth,
  IActionPort,
  IInboxPort,
  IWorkspaceStore,
  InboxPage,
  ListActionsInput,
  ListInboxItemsInput,
  ListRunsInput,
  MeshResult,
  SendInboxItemInput,
  SentInboxItem,
  TriggerRunInput,
  TriggeredRun,
} from "@dev-mesh/domain/repositories";
import {
  ActionRecordSchema,
  ActionRunSchema,
  DeviceSchema,
  InboxItemRecordSchema,
  type ActionRecord,
  type ActionRun,
  type Device,
  type InboxItemRecord,
} from "@dev-mesh/domain/schemas";
import { z } from "zod";
import type { ConvexLike } from "./convexLike";

/*
 * A deliberately small adapter: only the control-plane calls the four MCP tools
 * need, so the server cannot approve, propose, claim, complete, revoke or rotate
 * anything. The envelopes and function names mirror
 * `apps/cli/src/transport/convexControlPlane.ts`.
 * TODO: dedupe with the CLI and web adapters once they move to a shared package.
 */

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

/** Presence of one device, as `presence.list` reports it. */
export type PresenceEntry = z.infer<typeof PresenceEntrySchema>;
/** The last telemetry snapshot a device stored, as `devices.list` reports it. */
export type StoredTelemetry = NonNullable<z.infer<typeof DeviceTelemetryViewSchema>["telemetry"]>;

const query = (name: string) => makeFunctionReference<"query">(name);
const mutation = (name: string) => makeFunctionReference<"mutation">(name);

/** The public Convex functions of `@dev-mesh/convex-api` this server calls, by name. */
const api = {
  devices: { list: query("devices:list") },
  inboxItems: { send: mutation("inboxItems:send"), list: query("inboxItems:list") },
  presence: { list: query("presence:list") },
  actions: { list: query("actions:list") },
  actionRuns: {
    trigger: mutation("actionRuns:trigger"),
    listRecent: query("actionRuns:listRecent"),
  },
} as const;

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

/** Unwraps the `{ data, error }` envelope; a payload that does not map is never trusted. */
async function call<T, U = T>(
  request: Promise<unknown>,
  map?: (data: T) => U | null,
  what = "response",
): MeshResult<U> {
  let envelope: { data: T | null; error: ApiErrorLike | null } | null;
  try {
    envelope = (await request) as typeof envelope;
  } catch {
    // A transport failure's text is not forwarded: it can echo request arguments.
    return {
      data: null,
      error: toMeshError({
        code: "INVALID_ARGUMENT",
        message: "The control plane could not be reached or rejected the request.",
      }),
    };
  }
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

function parseAction(raw: unknown): ActionRecord | null {
  const parsed = ActionRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function parseRun(raw: unknown): ActionRun | null {
  const parsed = ActionRunSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** The ports the MCP tools use; nothing else of the control plane is reachable from here. */
export interface McpControlPlanePort
  extends
    Pick<IWorkspaceStore, "listDevices">,
    Pick<IInboxPort, "send" | "list">,
    Pick<IActionPort, "listActions" | "triggerRun" | "listRuns"> {
  listPresence(auth: DeviceAuth): MeshResult<PresenceEntry[]>;
  listTelemetry(auth: DeviceAuth): MeshResult<Record<string, StoredTelemetry>>;
}

export class McpControlPlane implements McpControlPlanePort {
  constructor(private readonly convex: ConvexLike) {}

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

  /** Rows that do not parse (a tampered or corrupt entry) are left out: they can be neither approved nor run. */
  listActions(auth: DeviceAuth, input: ListActionsInput = {}): MeshResult<ActionRecord[]> {
    return call<unknown[], ActionRecord[]>(
      this.convex.query(api.actions.list, defined({ ...authArgs(auth), ...input })),
      (rows) => rows.map(parseAction).filter((row): row is ActionRecord => row !== null),
      "action list",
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
}

/**
 * The inbox use cases are typed against the full `IInboxPort`. This view hands
 * them `send` and `list` and refuses everything else, so even a future use case
 * could not pin or delete an item through the MCP server.
 */
export function asInboxPort(plane: Pick<IInboxPort, "send" | "list">): IInboxPort {
  const refused = (): MeshResult<void> =>
    Promise.resolve({
      data: null,
      error: createMeshError("UNAUTHORIZED", "The MCP server does not expose this operation."),
    });
  return {
    send: (auth, input) => plane.send(auth, input),
    list: (auth, input) => plane.list(auth, input),
    togglePin: refused,
    remove: refused,
  };
}
