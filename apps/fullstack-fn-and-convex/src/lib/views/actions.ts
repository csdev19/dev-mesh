import type {
  ActionApprovalStatus,
  ActionRecord,
  ActionRun,
  ActionRunRejectionReason,
  ActionRunStatus,
  DeviceRole,
} from "@dev-mesh/domain/schemas";
import type { DeviceWithTelemetry, PresenceEntry } from "../control-plane/controlPlane";
import { can } from "../roles/gating";
import { describeParam, type ParamFieldView } from "./actionParams";
import { buildNodeViews, type NodeStatus } from "./nodes";
import { sanitizeInline } from "./runOutput";

/** How many runs each action card lists. */
export const RUNS_PER_ACTION = 5;

export const OWNER_ONLY_REASON = "Owner devices only";

export type ApprovalTone = "ok" | "pending" | "bad";

export interface ApprovalView {
  readonly status: ActionApprovalStatus;
  readonly label: string;
  readonly tone: ApprovalTone;
}

export const APPROVAL_VIEW: Readonly<Record<ActionApprovalStatus, ApprovalView>> = {
  approved: { status: "approved", label: "approved", tone: "ok" },
  pending_approval: { status: "pending_approval", label: "pending approval", tone: "pending" },
  rejected: { status: "rejected", label: "rejected", tone: "bad" },
};

export type RunTone = "neutral" | "active" | "success" | "warning" | "danger";

export interface RunStatusView {
  readonly label: string;
  readonly tone: RunTone;
  /** Still moving: the row will change on its own. */
  readonly live: boolean;
}

export const RUN_STATUS_VIEW: Readonly<Record<ActionRunStatus, RunStatusView>> = {
  queued: { label: "queued", tone: "neutral", live: true },
  running: { label: "running", tone: "active", live: true },
  succeeded: { label: "succeeded", tone: "success", live: false },
  failed: { label: "failed", tone: "danger", live: false },
  timed_out: { label: "timed out", tone: "warning", live: false },
  rejected: { label: "rejected", tone: "danger", live: false },
};

export const REJECTION_MESSAGE: Readonly<Record<ActionRunRejectionReason, string>> = {
  BAD_SIGNATURE: "the host could not verify the signature",
  NOT_OWNER: "the host does not trust this device as an owner",
  STALE: "the request was too old when the host saw it",
  REPLAY: "the host had already seen this request",
  REPLAY_CACHE_FULL: "the host's replay cache is full",
  VERSION_MISMATCH: "the host approved a different version of this action",
  CWD_NOT_ALLOWED: "the working directory is not allowed on the host",
  TARGET_MISMATCH: "the request was addressed to another host",
  NOT_APPROVED: "the action is not approved on the host",
  EXPIRED: "no host picked it up in time (is the daemon running?)",
  TOO_MANY_CONCURRENT: "the host is already running its maximum of runs",
  INVALID_RUN: "the request was malformed",
  INVALID_PARAMS: "the parameters did not satisfy the host's definition",
};

export interface RunRowView {
  readonly id: string;
  readonly runId: string;
  readonly status: ActionRunStatus;
  readonly statusLabel: string;
  readonly tone: RunTone;
  readonly live: boolean;
  /** Exit code or rejection reason, in plain words; `undefined` when there is nothing to add. */
  readonly detail: string | undefined;
  readonly issuedAt: number;
  readonly durationLabel: string | undefined;
  /** `name=value` pairs, printable characters only. */
  readonly paramsText: string;
  readonly issuerName: string | undefined;
  readonly hasOutput: boolean;
  readonly run: ActionRun;
}

export interface RunAvailability {
  readonly allowed: boolean;
  /** Why it is not; shown as the tooltip and as visible text next to the control. */
  readonly reason: string | null;
}

export interface ActionCardView {
  readonly id: string;
  readonly action: ActionRecord;
  readonly slug: string;
  readonly label: string;
  readonly description: string | undefined;
  readonly projectTag: string | undefined;
  readonly approval: ApprovalView;
  readonly params: readonly ParamFieldView[];
  readonly presets: ActionRecord["presets"];
  readonly run: RunAvailability;
  readonly edit: RunAvailability;
  readonly runs: readonly RunRowView[];
  readonly hostName: string;
  readonly hostStatus: NodeStatus;
}

export interface HostGroupView {
  readonly deviceId: string;
  readonly name: string;
  readonly status: NodeStatus;
  readonly isSelf: boolean;
  readonly actions: readonly ActionCardView[];
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
}

export interface AvailabilityInput {
  readonly role: DeviceRole;
  readonly approval: ActionApprovalStatus;
  readonly hostName: string;
  readonly hostStatus: NodeStatus;
}

/**
 * Whether this viewer may trigger the action now. The role comes first: a guest
 * is told "Owner devices only" whatever the action's state is. The service layer
 * repeats the role and approval checks, so a disabled control is also not callable.
 */
export function runAvailability(input: AvailabilityInput): RunAvailability {
  if (!can(input.role, "triggerRun")) return { allowed: false, reason: OWNER_ONLY_REASON };
  if (input.hostStatus === "revoked") return { allowed: false, reason: "This host is revoked" };
  if (input.approval === "pending_approval") {
    return {
      allowed: false,
      reason: `Waiting for approval on ${input.hostName}: run dev-mesh approve there`,
    };
  }
  if (input.approval === "rejected") {
    return { allowed: false, reason: `Rejected on ${input.hostName}` };
  }
  return { allowed: true, reason: null };
}

/** Who may propose an edit: owners, for an action on another, active host. */
export function editAvailability(input: {
  readonly role: DeviceRole;
  readonly hostStatus: NodeStatus;
  readonly isSelf: boolean;
}): RunAvailability {
  if (!can(input.role, "editActions")) return { allowed: false, reason: OWNER_ONLY_REASON };
  if (input.isSelf) return { allowed: false, reason: "Edit an action on its own host" };
  if (input.hostStatus === "revoked") return { allowed: false, reason: "This host is revoked" };
  return { allowed: true, reason: null };
}

export interface BuildActionGroupsInput {
  readonly actions: readonly ActionRecord[];
  readonly devices: readonly DeviceWithTelemetry[];
  readonly presence: readonly PresenceEntry[];
  readonly runs: readonly ActionRun[];
  readonly self: { readonly deviceId: string; readonly role: DeviceRole };
  readonly now: number;
  readonly runsPerAction?: number | undefined;
}

function runRow(run: ActionRun, deviceNames: ReadonlyMap<string, string>): RunRowView {
  const status = RUN_STATUS_VIEW[run.status];
  let detail: string | undefined;
  if (run.status === "rejected") {
    detail = run.rejectionReason === undefined ? undefined : REJECTION_MESSAGE[run.rejectionReason];
  } else if (run.exitCode !== undefined && run.status !== "succeeded") {
    detail = `exit code ${run.exitCode}`;
  }
  const durationMs =
    run.startedAt !== undefined && run.finishedAt !== undefined
      ? run.finishedAt - run.startedAt
      : null;
  return {
    id: run.id,
    runId: run.runId,
    status: run.status,
    statusLabel: status.label,
    tone: status.tone,
    live: status.live,
    detail,
    issuedAt: run.issuedAt,
    durationLabel: durationMs === null || durationMs < 0 ? undefined : formatDuration(durationMs),
    paramsText: sanitizeInline(
      Object.entries(run.params)
        .map(([name, value]) => `${name}=${value}`)
        .join(" "),
    ),
    issuerName: deviceNames.get(run.issuerDeviceId),
    hasOutput: run.outputCiphertext !== undefined,
    run,
  };
}

/**
 * The Actions screen's model: one group per host that declares actions (this
 * device first, then online, offline, revoked), each action with its approval
 * state, parameter fields, what the viewer may do and its newest runs.
 */
export function buildActionGroups(input: BuildActionGroupsInput): HostGroupView[] {
  const nodes = buildNodeViews({
    devices: input.devices,
    presence: input.presence,
    selfDeviceId: input.self.deviceId,
    now: input.now,
  });
  const deviceNames = new Map(input.devices.map(({ device }) => [device.id, device.name]));
  const limit = input.runsPerAction ?? RUNS_PER_ACTION;

  const runsByAction = new Map<string, ActionRun[]>();
  for (const run of input.runs) {
    const list = runsByAction.get(run.actionId) ?? [];
    list.push(run);
    runsByAction.set(run.actionId, list);
  }

  const actionsByHost = new Map<string, ActionRecord[]>();
  for (const action of input.actions) {
    const list = actionsByHost.get(action.targetDeviceId) ?? [];
    list.push(action);
    actionsByHost.set(action.targetDeviceId, list);
  }

  const hosts = nodes
    .filter((node) => actionsByHost.has(node.id))
    .map((node) => ({
      deviceId: node.id,
      name: node.name,
      status: node.status,
      isSelf: node.isSelf,
    }));
  // A catalog row can outlive its device record; keep it visible, offline, never runnable.
  const known = new Set(nodes.map((node) => node.id));
  for (const deviceId of actionsByHost.keys()) {
    if (!known.has(deviceId)) {
      hosts.push({ deviceId, name: "Unknown host", status: "revoked", isSelf: false });
    }
  }

  return hosts.map((host): HostGroupView => {
    const cards = (actionsByHost.get(host.deviceId) ?? [])
      .map((action): ActionCardView => {
        const runs = (runsByAction.get(action.id) ?? [])
          .slice()
          .sort((a, b) => b.issuedAt - a.issuedAt)
          .slice(0, limit)
          .map((run) => runRow(run, deviceNames));
        return {
          id: action.id,
          action,
          slug: action.slug,
          label: action.label,
          description: action.description,
          projectTag: action.projectTag,
          approval: APPROVAL_VIEW[action.approvalStatus],
          params: action.paramsSchema.map(describeParam),
          presets: action.presets,
          run: runAvailability({
            role: input.self.role,
            approval: action.approvalStatus,
            hostName: host.name,
            hostStatus: host.status,
          }),
          edit: editAvailability({
            role: input.self.role,
            hostStatus: host.status,
            isSelf: host.isSelf,
          }),
          runs,
          hostName: host.name,
          hostStatus: host.status,
        };
      })
      .slice()
      .sort(
        (a, b) =>
          (a.projectTag ?? "").localeCompare(b.projectTag ?? "") || a.label.localeCompare(b.label),
      );
    return { ...host, actions: cards };
  });
}
