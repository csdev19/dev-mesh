import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { inboxItemAad } from "@dev-mesh/application";
import {
  encryptPayload,
  generateDeviceToken,
  generateSigningKeypair,
  generateWorkspaceKey,
} from "@dev-mesh/crypto";
import type {
  ActionRunPage,
  DeviceAuth,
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
import type {
  ActionRecord,
  ActionRun,
  Device,
  InboxItemRecord,
  LocalCredentials,
} from "@dev-mesh/domain/schemas";
import type { McpControlPlanePort, PresenceEntry, StoredTelemetry } from "../../src/controlPlane";
import type { PolicyState } from "../../src/policy";
import { createServer, type ServerDeps } from "../../src/server";

export async function makeCredentials(
  role: LocalCredentials["role"] = "owner",
  overrides: Partial<LocalCredentials> = {},
): Promise<LocalCredentials> {
  const keys = await generateSigningKeypair();
  return {
    convexUrl: "https://mesh.example.convex.cloud",
    workspaceId: "ws1",
    deviceId: "dev-self",
    role,
    deviceName: "laptop",
    deviceToken: generateDeviceToken(),
    signPublicKey: keys.publicKey,
    signPrivateKey: keys.privateKey,
    workspaceKey: generateWorkspaceKey(),
    keyVersion: 1,
    ...overrides,
  };
}

export function device(partial: Partial<Device> & Pick<Device, "id" | "name">): Device {
  return {
    workspaceId: "ws1",
    role: "runner",
    platform: "linux",
    capabilities: [],
    signPublicKey: "c2lnbi1rZXk",
    keyVersion: 1,
    createdAt: 1,
    ...partial,
  };
}

export const HASH = "a".repeat(64);

export function actionRecord(partial: Partial<ActionRecord> = {}): ActionRecord {
  return {
    id: "act1",
    workspaceId: "ws1",
    targetDeviceId: "dev-gpu",
    slug: "run-tests",
    label: "Run tests",
    executable: "bun",
    argsTemplate: ["test", "{{suite}}"],
    paramsSchema: [{ name: "suite", pattern: "[a-z/]+", required: true }],
    cwd: "/home/dev/app",
    timeoutMs: 60_000,
    presets: [],
    approvalStatus: "approved",
    versionHash: HASH,
    proposedByDeviceId: "dev-gpu",
    updatedAt: 1,
    ...partial,
  };
}

/** An in-memory control plane that records every call, so tests can assert what was NOT called. */
export class FakePlane implements McpControlPlanePort {
  readonly calls: string[] = [];
  devices: Device[] = [];
  presence: PresenceEntry[] = [];
  telemetry: Record<string, StoredTelemetry> = {};
  actions: ActionRecord[] = [];
  runs: ActionRun[] = [];
  inbox: InboxItemRecord[] = [];
  triggered: TriggerRunInput[] = [];
  failWith: { method: string; code: string; message: string } | undefined;
  private seq = 0;

  private guard<T>(method: string, run: () => T): MeshResult<T> {
    this.calls.push(method);
    if (this.failWith?.method === method) {
      const { code, message } = this.failWith;
      return Promise.resolve({ data: null, error: { code, message } as never });
    }
    return Promise.resolve({ data: run(), error: null });
  }

  listDevices(_auth: DeviceAuth) {
    return this.guard("listDevices", () => this.devices);
  }
  listPresence(_auth: DeviceAuth): MeshResult<PresenceEntry[]> {
    return this.guard("listPresence", () => this.presence);
  }
  listTelemetry(_auth: DeviceAuth) {
    return this.guard("listTelemetry", () => this.telemetry);
  }
  listActions(_auth: DeviceAuth, input: ListActionsInput = {}) {
    return this.guard("listActions", () =>
      this.actions.filter(
        (a) => input.targetDeviceId === undefined || a.targetDeviceId === input.targetDeviceId,
      ),
    );
  }
  triggerRun(_auth: DeviceAuth, input: TriggerRunInput): MeshResult<TriggeredRun> {
    return this.guard("triggerRun", () => {
      this.triggered.push(input);
      return { id: `row${String(++this.seq)}`, runId: input.runId, status: "queued" as const };
    });
  }
  listRuns(_auth: DeviceAuth, _input: ListRunsInput = {}): MeshResult<ActionRunPage> {
    return this.guard("listRuns", () => ({ runs: this.runs }));
  }
  send(_auth: DeviceAuth, input: SendInboxItemInput): MeshResult<SentInboxItem> {
    return this.guard("send", () => {
      const id = `item${String(++this.seq)}`;
      this.inbox.unshift({
        id,
        ciphertext: input.ciphertext,
        nonce: input.nonce,
        keyVersion: input.keyVersion,
        kind: input.kind,
        sourceDeviceId: input.sourceDeviceId,
        pinned: false,
        createdAt: 1,
        expiresAt: input.expiresAt,
      });
      return { id, expiresAt: input.expiresAt };
    });
  }
  list(_auth: DeviceAuth, _input: ListInboxItemsInput = {}): MeshResult<InboxPage> {
    return this.guard("list", () => ({ items: this.inbox }));
  }

  /** Puts a record in the inbox exactly as another device would have sealed it. */
  async seedItem(credentials: LocalCredentials, payload: object, id = `seed${String(++this.seq)}`) {
    const blob = await encryptPayload(
      credentials.workspaceKey,
      JSON.stringify(payload),
      inboxItemAad(credentials.workspaceId, credentials.keyVersion),
    );
    this.inbox.push({
      id,
      ciphertext: blob.ciphertext,
      nonce: blob.nonce,
      keyVersion: credentials.keyVersion,
      kind: "note",
      pinned: false,
      createdAt: 1000,
    });
  }
}

export const policyAbsent: PolicyState = { status: "absent" };
export const policyOf = (
  policy: Partial<Extract<PolicyState, { status: "loaded" }>["policy"]> = {},
): PolicyState => ({
  status: "loaded",
  policy: {
    readOnly: false,
    revealInboxSecrets: false,
    allowInboxSend: true,
    allowRunAction: true,
    allowedSlugs: ["run-tests", "deploy"],
    allowedDevices: ["goodspeed"],
    ...policy,
  },
});

export interface Connected {
  readonly client: Client;
  readonly plane: FakePlane;
  readonly credentials: LocalCredentials;
  call(name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
}

export interface ToolOutcome {
  readonly isError: boolean;
  readonly text: string;
  readonly json: any;
}

/** A real MCP client wired to the server through the SDK's in-memory transport. */
export async function connect(
  options: {
    credentials?: LocalCredentials;
    plane?: FakePlane;
    policy?: PolicyState;
    readOnly?: boolean;
    deps?: Partial<ServerDeps>;
  } = {},
): Promise<Connected> {
  const credentials = options.credentials ?? (await makeCredentials());
  const plane = options.plane ?? new FakePlane();
  const server = createServer({
    credentials,
    plane,
    loadPolicy: () => options.policy ?? policyAbsent,
    readOnly: options.readOnly ?? false,
    pollIntervalMs: 1,
    sleep: async () => {},
    ...options.deps,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    plane,
    credentials,
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      const first = (result.content as { type: string; text: string }[])[0];
      const text = first?.type === "text" ? first.text : "";
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { isError: result.isError === true, text, json };
    },
  };
}

/** Runs the two-step `mesh_inbox_send` flow: preview, then the exact token. */
export async function sendConfirmed(
  connected: Connected,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  const preview = await connected.call("mesh_inbox_send", args);
  const token = preview.json?.confirmationToken as string | undefined;
  if (token === undefined) return preview;
  return connected.call("mesh_inbox_send", { ...args, confirmationToken: token });
}

/** True when `text` holds a C0/C1 control (other than tab and newline) or a bidi override. */
export function hasDangerousChars(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const control =
      (code <= 0x1f && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);
    const bidi = (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
    if (control || bidi || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}
