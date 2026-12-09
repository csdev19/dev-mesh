import {
  createNonceCache,
  sealActionRunOutput,
  verifyActionRunOnRunner,
  type NonceCache,
} from "@dev-mesh/application";
import { hashToken } from "@dev-mesh/crypto";
import { scanSecrets } from "@dev-mesh/domain/classifiers";
import type {
  ClaimRunInput,
  CompleteRunInput,
  DeviceAuth,
  MeshResult,
} from "@dev-mesh/domain/repositories";
import type { ActionRun, Device, LocalCredentials } from "@dev-mesh/domain/schemas";
import { startExecution, type ExecuteInput, type RunningExecution } from "./executor";
import type { InflightStore, StoredCompletion } from "./inflight";
import { OwnerKeyCache } from "./ownerKeys";
import { sanitizeInline, sanitizingLogger } from "../sanitize";
import type { ActionsStore, PolicyStore } from "../storage/policy";
import type { TrustCacheStore } from "../storage/trustCache";

export interface RunnerLogger {
  info(line: string): void;
  warn(line: string): void;
}

/** What the runner needs from the control plane. */
export interface RunnerPlane {
  claimRun(auth: DeviceAuth, input: ClaimRunInput): MeshResult<ActionRun>;
  completeRun(auth: DeviceAuth, input: CompleteRunInput): MeshResult<ActionRun>;
  listDevices(auth: DeviceAuth): MeshResult<Device[]>;
}

export interface ActionRunnerDeps {
  readonly plane: RunnerPlane;
  /** Read fresh for every run: a `sync-key` rotation must be picked up without a restart. */
  readonly loadCredentials: () => Promise<LocalCredentials>;
  readonly policy: PolicyStore;
  readonly actions: ActionsStore;
  readonly trust: TrustCacheStore;
  readonly inflight: InflightStore;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly log: RunnerLogger;
  readonly now?: () => number;
  /** Runs issued before this instant are refused: the nonce cache lives in memory only. */
  readonly startedAtMs?: number;
  readonly nonces?: NonceCache;
  readonly killGraceMs?: number;
  /** Injectable for tests that must not spawn. */
  readonly execute?: (input: ExecuteInput) => RunningExecution;
}

const SECRET_NAME = /secret|token|passw|credential|api.?key|private/i;
const KILL_MARGIN_MS = 10_000;

/** `name=value` pairs for a log line; a value that looks like a secret is never printed. */
export function describeParams(params: Readonly<Record<string, unknown>>): string {
  const parts = Object.entries(params).map(([name, raw]) => {
    const value = typeof raw === "string" ? raw : "";
    const hidden =
      SECRET_NAME.test(name) || scanSecrets(`${name}=${value}`).hasSecret || value.length > 80;
    return `${sanitizeInline(name.slice(0, 64))}=${hidden ? "[redacted]" : sanitizeInline(JSON.stringify(value))}`;
  });
  return parts.length === 0 ? "(no params)" : parts.join(" ");
}

function readString(row: unknown, key: string): string | null {
  if (typeof row !== "object" || row === null) return null;
  const value = (row as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
}

/**
 * The runner side of ADR 0009: it takes rows from the control plane's queue,
 * decides on its own whether each may run, and executes ONLY what its local,
 * host-approved definition and the validated parameters produce.
 *
 * Per run: refresh owner keys (revocations apply at once) -> verify
 * (`verifyActionRunOnRunner`) -> claim -> persist an in-flight marker -> spawn ->
 * seal the tail -> ONE `completeRun`. A failed verification is reported as
 * `rejected` with its reason and never spawns. A run that is only waiting for a
 * free slot stays queued and is looked at again when a slot frees.
 */
export class ActionRunner {
  private readonly log: RunnerLogger;
  private readonly nonces: NonceCache;
  private readonly owners: OwnerKeyCache;
  private readonly now: () => number;
  private readonly startedAtMs: number;
  private readonly execute: (input: ExecuteInput) => RunningExecution;
  private readonly executions = new Map<string, RunningExecution>();
  private readonly background = new Set<Promise<void>>();
  /** Runs this process already took a decision on; a queue push never repeats one. */
  private readonly handled = new Set<string>();
  private readonly deferredLogged = new Set<string>();
  private active = 0;
  private chain: Promise<void> = Promise.resolve();
  private lastRows: readonly unknown[] = [];

  constructor(private readonly deps: ActionRunnerDeps) {
    // Every line may carry control-plane text (ids, names, params): neutralise at the sink.
    this.log = sanitizingLogger(deps.log);
    this.nonces = deps.nonces ?? createNonceCache();
    this.owners = new OwnerKeyCache(deps.trust, deps.plane);
    this.now = deps.now ?? Date.now;
    this.startedAtMs = deps.startedAtMs ?? this.now();
    this.execute = deps.execute ?? startExecution;
  }

  get activeRuns(): number {
    return this.active;
  }

  /** The owner keys currently accepted (pinned, SAS-verified, not revoked). */
  ownerKeys(): ReturnType<OwnerKeyCache["current"]> {
    return this.owners.current();
  }

  /** Re-reads the device list; also what the daemon's revocation loop calls. */
  async refreshOwners(): Promise<void> {
    const credentials = await this.deps.loadCredentials();
    await this.owners.refresh(await authOf(credentials), credentials);
  }

  /** Queue push. Calls are serialised, so two pushes can never interleave their decisions. */
  handleQueued(rows: readonly unknown[]): Promise<void> {
    this.lastRows = rows;
    const next = this.chain.then(() => this.processRows(rows));
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Runs and drains whatever is currently being executed. */
  async idle(): Promise<void> {
    await this.chain;
    while (this.background.size > 0) await Promise.allSettled(this.background);
  }

  /** Daemon shutdown: kills every child (process group) and reports them. */
  async shutdown(reason = "The daemon was stopped while this run was in progress."): Promise<void> {
    for (const execution of this.executions.values()) execution.cancel(reason);
    await this.idle();
  }

  /**
   * At start-up: reports runs this host claimed in an earlier process and never
   * finished (`timed_out` when their deadline passed, else `failed`), and
   * retries completions the network swallowed.
   */
  async recoverOrphans(): Promise<void> {
    for (const record of this.deps.inflight.all()) {
      if (this.executions.has(record.runId)) continue;
      if (record.completion === undefined) {
        const now = this.now();
        const timedOut = now >= record.deadlineAt;
        const completion = await this.seal(
          record.runId,
          timedOut ? "timed_out" : "failed",
          undefined,
          timedOut
            ? "The daemon stopped, and the run's time limit passed before it could report."
            : "The daemon stopped while this run was in progress.",
          now,
        );
        this.deps.inflight.complete(record.runId, completion);
        this.log.warn(
          `run ${record.runId}: recovered after a restart, reporting ${completion.status}`,
        );
      }
    }
    await this.flushPending();
  }

  /** Retries every stored completion the control plane has not accepted yet. */
  async flushPending(): Promise<void> {
    for (const record of this.deps.inflight.all()) {
      if (record.completion !== undefined) await this.report(record.runId, record.completion);
    }
  }

  // -- decisions -------------------------------------------------------------

  private async processRows(rows: readonly unknown[]): Promise<void> {
    for (const row of rows) {
      const runId = readString(row, "runId");
      if (runId === null) {
        this.log.warn("Ignoring a queued row without a usable runId.");
        continue;
      }
      if (this.handled.has(runId) || this.executions.has(runId)) continue;
      try {
        await this.consider(runId, row);
      } catch (error) {
        this.log.warn(
          `run ${runId}: internal error, left queued (${error instanceof Error ? error.message : "unknown"})`,
        );
      }
    }
  }

  private async consider(runId: string, row: unknown): Promise<void> {
    const credentials = await this.deps.loadCredentials();
    const auth = await authOf(credentials);
    await this.owners.refresh(auth, credentials);
    const { policy, problem } = await this.deps.policy.load();
    if (problem !== undefined) this.log.warn(`policy: ${problem} Using the closed default.`);

    const actionId = readString(row, "actionId");
    const local = actionId === null ? null : await this.deps.actions.approvedByActionId(actionId);
    const verdict = await verifyActionRunOnRunner({
      run: row,
      localApprovedAction: local,
      ownerPublicKeys: this.owners.current(),
      seenNonces: this.nonces,
      nowMs: this.now(),
      workspaceId: credentials.workspaceId,
      runnerDeviceId: credentials.deviceId,
      policy,
      activeRuns: this.active,
      minIssuedAtMs: this.startedAtMs,
    });

    if (verdict.ok || !verdict.retryable) this.deferredLogged.delete(runId);
    if (!verdict.ok) {
      if (verdict.retryable) {
        if (!this.deferredLogged.has(runId)) {
          this.deferredLogged.add(runId);
          this.log.info(`run ${runId}: waiting for a free slot (${this.active} active)`);
        }
        return;
      }
      const params = rowParams(row);
      this.log.warn(
        `REJECTED run ${runId}: ${verdict.reason}: ${verdict.message} ${describeParams(params)}`,
      );
      const done = await this.complete(auth, {
        runId,
        status: "rejected",
        rejectionReason: verdict.reason,
        finishedAt: this.now(),
      });
      if (done) this.handled.add(runId);
      return;
    }

    // Spawn only what the local definition produced; `verdict.run` is just the signed envelope.
    const { run, command } = verdict;
    this.handled.add(runId);
    this.active += 1;
    let claimed = false;
    try {
      const result = await this.deps.plane.claimRun(auth, { runId });
      claimed = result.error === null;
      if (result.error) {
        this.log.warn(`run ${runId}: claim failed (${result.error.code}); not executed`);
      }
    } catch {
      this.log.warn(`run ${runId}: claim failed (network); not executed`);
    }
    if (!claimed) {
      this.active -= 1;
      return;
    }

    const startedAt = this.now();
    const killGraceMs = this.deps.killGraceMs ?? 5_000;
    // The very definition that was verified; never re-read from disk.
    const timeoutMs = (local as NonNullable<typeof local>).definition.timeoutMs;
    this.deps.inflight.put({
      runId,
      startedAt,
      deadlineAt: startedAt + timeoutMs + killGraceMs + KILL_MARGIN_MS,
    });
    this.log.info(
      `run ${runId}: executing ${command.executable} (${command.argv.length} args) ${describeParams(run.params)}`,
    );

    const execution = this.execute({
      executable: command.executable,
      argv: command.argv,
      cwd: command.cwd,
      timeoutMs,
      allowedCwdPrefixes: policy.allowedCwdPrefixes,
      env: this.deps.env,
      killGraceMs,
    });
    this.executions.set(runId, execution);
    const task = this.finish(runId, timeoutMs, execution).finally(() => {
      this.background.delete(task);
    });
    this.background.add(task);
  }

  private async finish(
    runId: string,
    timeoutMs: number,
    execution: RunningExecution,
  ): Promise<void> {
    try {
      const outcome = await execution.result;
      let completion: StoredCompletion;
      switch (outcome.kind) {
        case "cwd_rejected":
          this.log.warn(`REJECTED run ${runId}: CWD_NOT_ALLOWED: ${outcome.message}`);
          completion = {
            status: "rejected",
            rejectionReason: "CWD_NOT_ALLOWED",
            finishedAt: this.now(),
          };
          break;
        case "spawn_failed":
          completion = await this.seal(runId, "failed", undefined, outcome.message, this.now());
          break;
        case "timed_out":
          completion = await this.seal(
            runId,
            "timed_out",
            undefined,
            `${outcome.tail}\n[dev-mesh] killed: exceeded the ${String(Math.round(timeoutMs / 1000))}s time limit`,
            this.now(),
          );
          break;
        case "cancelled":
          completion = await this.seal(
            runId,
            "failed",
            undefined,
            `${outcome.tail}\n[dev-mesh] killed: ${outcome.reason}`,
            this.now(),
          );
          break;
        case "exited":
          completion = await this.seal(
            runId,
            outcome.status,
            outcome.exitCode,
            outcome.signal !== undefined
              ? `${outcome.tail}\n[dev-mesh] ended by signal ${outcome.signal}`
              : outcome.tail,
            this.now(),
          );
          break;
      }
      this.deps.inflight.complete(runId, completion);
      await this.report(runId, completion);
    } catch (error) {
      // Leave the marker: the next start reports this run.
      this.log.warn(
        `run ${runId}: could not finish cleanly (${error instanceof Error ? error.message : "unknown"})`,
      );
    } finally {
      this.executions.delete(runId);
      this.active -= 1;
      // A slot is free: look again at what was waiting for one.
      if (this.deferredLogged.size > 0) this.handleQueued(this.lastRows).catch(() => undefined);
    }
  }

  private async seal(
    runId: string,
    status: StoredCompletion["status"],
    exitCode: number | undefined,
    text: string,
    finishedAt: number,
  ): Promise<StoredCompletion> {
    const credentials = await this.deps.loadCredentials();
    const completion: StoredCompletion = {
      status,
      ...(exitCode !== undefined ? { exitCode } : {}),
      finishedAt,
    };
    if (text.trim() === "") return completion;
    const sealed = await sealActionRunOutput({
      workspaceKey: credentials.workspaceKey,
      workspaceId: credentials.workspaceId,
      runId,
      keyVersion: credentials.keyVersion,
      text,
    });
    if (sealed.error) {
      this.log.warn(`run ${runId}: output not sent (${sealed.error.message})`);
      return completion;
    }
    return { ...completion, ...sealed.data };
  }

  /** One `completeRun`; keeps the stored completion for a retry when the network fails. */
  private async report(runId: string, completion: StoredCompletion): Promise<void> {
    const credentials = await this.deps.loadCredentials();
    const auth = await authOf(credentials);
    if (await this.complete(auth, { runId, ...completion })) {
      this.deps.inflight.remove(runId);
      this.log.info(`run ${runId}: ${completion.status}`);
    }
  }

  /**
   * Sends one completion. `true` when the control plane accepted it or will
   * never accept it (the run is already final); `false` for a transient failure.
   */
  private async complete(auth: DeviceAuth, input: CompleteRunInput): Promise<boolean> {
    try {
      let result = await this.deps.plane.completeRun(auth, input);
      if (
        (result.error?.code as string | undefined) === "INVALID_ARGUMENT" &&
        input.outputCiphertext !== undefined
      ) {
        // e.g. the key version moved on: the status matters more than the tail.
        const { outputCiphertext, outputNonce, outputKeyVersion, ...bare } = input;
        void outputCiphertext;
        void outputNonce;
        void outputKeyVersion;
        result = await this.deps.plane.completeRun(auth, bare);
      }
      if (result.error === null) return true;
      const code = result.error.code as string;
      if (code === "CONFLICT" || code === "UNAUTHORIZED" || code === "INVALID_ARGUMENT") {
        this.log.warn(`run ${input.runId}: completion refused (${code}); dropping it`);
        return true;
      }
      this.log.warn(`run ${input.runId}: completion failed (${code}); will retry`);
      return false;
    } catch {
      this.log.warn(`run ${input.runId}: completion failed (network); will retry`);
      return false;
    }
  }
}

function rowParams(row: unknown): Record<string, unknown> {
  if (typeof row !== "object" || row === null) return {};
  const params = (row as Record<string, unknown>).params;
  return typeof params === "object" && params !== null && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}

async function authOf(credentials: LocalCredentials): Promise<DeviceAuth> {
  return {
    workspaceId: credentials.workspaceId,
    tokenHash: await hashToken(credentials.deviceToken),
  };
}
