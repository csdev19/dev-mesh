import { join } from "node:path";
import {
  ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS,
  ActionRunFinalStatusSchema,
  ActionRunRejectionReasonSchema,
} from "@dev-mesh/domain/schemas";
import { z } from "zod";
import { configDir, readPrivateFile, writePrivateFile } from "../storage/credentials";

export const RUNNER_STATE_FILE_NAME = "runner-state.json";

/** What `completeRun` will be sent for a run; kept on disk until the control plane accepted it. */
const CompletionSchema = z.object({
  status: ActionRunFinalStatusSchema,
  exitCode: z.number().int().optional(),
  rejectionReason: ActionRunRejectionReasonSchema.optional(),
  outputCiphertext: z.string().max(ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS).optional(),
  outputNonce: z.string().max(64).optional(),
  outputKeyVersion: z.number().int().positive().optional(),
  finishedAt: z.number().int().nonnegative(),
});
export type StoredCompletion = z.infer<typeof CompletionSchema>;

const InflightRecordSchema = z.object({
  runId: z.string().min(1).max(128),
  startedAt: z.number().int().nonnegative(),
  /** `startedAt` + timeout + kill grace: a restart after this instant reports `timed_out`. */
  deadlineAt: z.number().int().nonnegative(),
  completion: CompletionSchema.optional(),
});
export type InflightRecord = z.infer<typeof InflightRecordSchema>;

const FileSchema = z.object({ version: z.literal(1), runs: z.record(z.string(), z.unknown()) });

/**
 * `<home>/.dev-mesh/runner-state.json` (mode `0600`): runs this host has claimed
 * and not yet reported. A record exists from just before the child starts until
 * the control plane accepted the completion, so a daemon that dies, restarts or
 * loses the network never leaves a run `running` forever: the next start reports
 * it. Holds ciphertext and ids only. The in-memory map is authoritative while
 * the process lives; every mutation is persisted synchronously.
 */
export class InflightStore {
  readonly path: string;
  private readonly records = new Map<string, InflightRecord>();

  private constructor(home: string) {
    this.path = join(configDir(home), RUNNER_STATE_FILE_NAME);
  }

  static async open(home: string): Promise<InflightStore> {
    const store = new InflightStore(home);
    try {
      const raw = await readPrivateFile(store.path);
      if (raw !== undefined) {
        const file = FileSchema.safeParse(JSON.parse(raw));
        if (file.success) {
          for (const value of Object.values(file.data.runs)) {
            const record = InflightRecordSchema.safeParse(value);
            if (record.success) store.records.set(record.data.runId, record.data);
          }
        }
      }
    } catch {
      // A corrupt state file only loses the recovery hint; it never blocks the daemon.
    }
    return store;
  }

  all(): InflightRecord[] {
    return [...this.records.values()];
  }

  get(runId: string): InflightRecord | undefined {
    return this.records.get(runId);
  }

  put(record: InflightRecord): void {
    this.records.set(record.runId, record);
    this.persist();
  }

  complete(runId: string, completion: StoredCompletion): void {
    const record = this.records.get(runId);
    if (record === undefined) return;
    this.records.set(runId, { ...record, completion });
    this.persist();
  }

  remove(runId: string): void {
    if (this.records.delete(runId)) this.persist();
  }

  private persist(): void {
    const runs = Object.fromEntries(this.records);
    writePrivateFile(this.path, `${JSON.stringify({ version: 1, runs }, null, 2)}\n`);
  }
}
