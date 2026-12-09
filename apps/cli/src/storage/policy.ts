import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeActionVersionHash, type LocalApprovedAction } from "@dev-mesh/application";
import {
  ActionDefinitionSchema,
  DEFAULT_HOST_POLICY,
  HostPolicySchema,
  type ActionDefinition,
  type HostPolicy,
} from "@dev-mesh/domain/schemas";
import { z } from "zod";
import {
  DEFAULT_DATA_PLANE_POLICY,
  DataPlanePolicySchema,
  type DataPlanePolicy,
} from "../dataPlane/policy";
import { sanitizeInline } from "../sanitize";
import { configDir, readPrivateFile, writePrivateFile } from "./credentials";

export const POLICY_FILE_NAME = "policy.json";
export const ACTIONS_FILE_NAME = "actions.json";

export interface LoadedDataPlanePolicy {
  readonly policy: DataPlanePolicy;
  /** Set when the section exists but cannot be used; the policy is then the closed default. */
  readonly problem?: string;
}

export interface LoadedPolicy {
  readonly policy: HostPolicy;
  /** Set when the file exists but cannot be used; the policy is then the closed default. */
  readonly problem?: string;
}

/**
 * `<home>/.dev-mesh/policy.json` (mode `0600`): the sovereign host policy. It is
 * written only by `dev-mesh actions policy` or by hand on this machine; no
 * control-plane response ever reaches this file. A missing file means the
 * closed default (no trust, one run at a time, no allowed cwd). An unreadable
 * or invalid file ALSO means the closed default, never a looser one.
 */
export class PolicyStore {
  readonly path: string;

  constructor(home: string) {
    this.path = join(configDir(home), POLICY_FILE_NAME);
  }

  async load(): Promise<LoadedPolicy> {
    let raw: string | undefined;
    try {
      raw = await readPrivateFile(this.path);
    } catch (error) {
      return { policy: DEFAULT_HOST_POLICY, problem: errorText(error) };
    }
    if (raw === undefined) return { policy: DEFAULT_HOST_POLICY };
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return { policy: DEFAULT_HOST_POLICY, problem: `${this.path} is not valid JSON.` };
    }
    const parsed = HostPolicySchema.safeParse(json);
    return parsed.success
      ? { policy: parsed.data }
      : {
          policy: DEFAULT_HOST_POLICY,
          problem: `${this.path} is invalid: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        };
  }

  /**
   * The `dataPlane` section (PTY bridge, relay). Missing section, missing file,
   * unreadable file or invalid values all mean the closed default (disabled).
   */
  async loadDataPlane(): Promise<LoadedDataPlanePolicy> {
    const raw = await this.readSection();
    if (raw.problem !== undefined) {
      return { policy: DEFAULT_DATA_PLANE_POLICY, problem: raw.problem };
    }
    if (raw.section === undefined) return { policy: DEFAULT_DATA_PLANE_POLICY };
    const parsed = DataPlanePolicySchema.safeParse(raw.section);
    return parsed.success
      ? { policy: parsed.data }
      : {
          policy: DEFAULT_DATA_PLANE_POLICY,
          problem: `${this.path} has an invalid "dataPlane" section: ${parsed.error.issues
            .map(describeIssue)
            .join("; ")}`,
        };
  }

  private async readSection(): Promise<{ section?: unknown; problem?: string }> {
    let raw: string | undefined;
    try {
      raw = await readPrivateFile(this.path);
    } catch (error) {
      return { problem: errorText(error) };
    }
    if (raw === undefined) return {};
    try {
      const json = JSON.parse(raw) as unknown;
      return typeof json === "object" && json !== null && "dataPlane" in json
        ? { section: (json as { dataPlane: unknown }).dataPlane }
        : {};
    } catch {
      return { problem: `${this.path} is not valid JSON.` };
    }
  }

  /** Writes the host policy. The hand-edited `dataPlane` section is carried over untouched. */
  save(policy: HostPolicy): void {
    const valid = HostPolicySchema.parse(policy);
    let section: unknown;
    try {
      const raw = readFileSync(this.path, "utf8");
      const json = JSON.parse(raw) as unknown;
      if (typeof json === "object" && json !== null && "dataPlane" in json) {
        section = (json as { dataPlane: unknown }).dataPlane;
      }
    } catch {
      // No file, or one we cannot read: there is nothing to carry over.
    }
    const out = section === undefined ? valid : { ...valid, dataPlane: section };
    writePrivateFile(this.path, `${JSON.stringify(out, null, 2)}\n`);
  }
}

const LocalActionEntrySchema = z.object({
  /** Control-plane id of the action row; bound by `actions sync` or `approve`. */
  actionId: z.string().min(1).max(128).optional(),
  definition: ActionDefinitionSchema,
  /** The hash a human approved on this machine; a definition that no longer matches it is not trusted. */
  approvedVersionHash: z.string().regex(/^[0-9a-f]{64}$/),
  approvedAt: z.number().int().nonnegative(),
  /** Newest owner-signed proposal applied through `trustOwners` (no rollback to an older one). */
  lastProposalIssuedAt: z.number().int().nonnegative().optional(),
});
export type LocalActionEntry = z.infer<typeof LocalActionEntrySchema>;

const ActionsFileSchema = z.object({
  version: z.literal(1),
  /** Keyed by slug. */
  actions: z.record(z.string(), z.unknown()),
  /**
   * Per-action high-water marks, keyed `<hostDeviceId>:<actionId>`: the newest
   * `proposedAt` this host applied, approved or published. They outlive the
   * entry (`actions rm` does not reset them), so a replayed older signed
   * proposal can never roll an action back.
   */
  proposalMarks: z.record(z.string(), z.number().int().nonnegative()).optional(),
});

/** Key of a high-water mark. */
export function proposalMarkKey(hostDeviceId: string, actionId: string): string {
  return `${hostDeviceId}:${actionId}`;
}

export interface LoadedActions {
  readonly entries: readonly LocalActionEntry[];
  /** Entries that failed validation are skipped (and therefore not runnable), never repaired. */
  readonly problems: readonly string[];
}

/**
 * `<home>/.dev-mesh/actions.json` (mode `0600`): the action definitions this
 * host approved, with the hash approved. This file, not the control plane, is
 * what the runner executes from.
 */
export class ActionsStore {
  readonly path: string;

  constructor(
    home: string,
    private readonly now: () => number = Date.now,
  ) {
    this.path = join(configDir(home), ACTIONS_FILE_NAME);
  }

  async load(): Promise<LoadedActions> {
    let raw: string | undefined;
    try {
      raw = await readPrivateFile(this.path);
    } catch (error) {
      return { entries: [], problems: [errorText(error)] };
    }
    if (raw === undefined) return { entries: [], problems: [] };
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return { entries: [], problems: [`${this.path} is not valid JSON.`] };
    }
    const file = ActionsFileSchema.safeParse(json);
    if (!file.success) return { entries: [], problems: [`${this.path} has an unknown format.`] };
    const entries: LocalActionEntry[] = [];
    const problems: string[] = [];
    for (const [slug, value] of Object.entries(file.data.actions)) {
      const entry = LocalActionEntrySchema.safeParse(value);
      if (!entry.success || entry.data.definition.slug !== slug) {
        problems.push(`Ignoring invalid local action "${slug}".`);
      } else {
        entries.push(entry.data);
      }
    }
    return { entries, problems };
  }

  async bySlug(slug: string): Promise<LocalActionEntry | null> {
    return (await this.load()).entries.find((entry) => entry.definition.slug === slug) ?? null;
  }

  /**
   * The approved copy the runner may execute for control-plane action `actionId`,
   * or `null`. An entry whose definition no longer hashes to what was approved
   * (the file was edited by hand) is NOT approved.
   */
  async approvedByActionId(actionId: string): Promise<LocalApprovedAction | null> {
    const { entries } = await this.load();
    const entry = entries.find((candidate) => candidate.actionId === actionId);
    if (entry === undefined) return null;
    return (await this.integrity(entry)) ? toApproved(entry) : null;
  }

  async integrity(entry: LocalActionEntry): Promise<boolean> {
    return (await computeActionVersionHash(entry.definition)) === entry.approvedVersionHash;
  }

  /** Newest `proposedAt` applied, approved or published for this action on this host (0 if none). */
  async proposalMark(hostDeviceId: string, actionId: string): Promise<number> {
    const raw = await readPrivateFile(this.path);
    if (raw === undefined) return 0;
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return 0;
    }
    const file = ActionsFileSchema.safeParse(json);
    const mark = file.success
      ? (file.data.proposalMarks?.[proposalMarkKey(hostDeviceId, actionId)] ?? 0)
      : 0;
    // Entries written before the marks existed carry their own value.
    const entry = (await this.load()).entries.find((candidate) => candidate.actionId === actionId);
    return Math.max(mark, entry?.lastProposalIssuedAt ?? 0);
  }

  /** Raises the high-water mark (never lowers it). */
  async recordProposalMark(hostDeviceId: string, actionId: string, at: number): Promise<void> {
    await this.write((_actions, marks) => {
      const key = proposalMarkKey(hostDeviceId, actionId);
      marks[key] = Math.max(marks[key] ?? 0, at);
    });
  }

  /**
   * Approves `definition` on this machine (the caller is the human at the
   * keyboard, or the verified `trustOwners` path). `proposal` raises the
   * action's high-water mark in the same write as the entry.
   */
  async approve(
    definition: ActionDefinition,
    options: {
      actionId?: string | undefined;
      proposal?: { hostDeviceId: string; proposedAt: number } | undefined;
    } = {},
  ): Promise<LocalActionEntry> {
    const versionHash = await computeActionVersionHash(definition);
    const existing = await this.bySlug(definition.slug);
    const entry: LocalActionEntry = {
      ...(options.actionId !== undefined
        ? { actionId: options.actionId }
        : existing?.actionId !== undefined
          ? { actionId: existing.actionId }
          : {}),
      definition,
      approvedVersionHash: versionHash,
      approvedAt: this.now(),
      ...(existing?.lastProposalIssuedAt !== undefined
        ? { lastProposalIssuedAt: existing.lastProposalIssuedAt }
        : {}),
    };
    const markKey =
      options.proposal !== undefined && entry.actionId !== undefined
        ? proposalMarkKey(options.proposal.hostDeviceId, entry.actionId)
        : null;
    await this.write((actions, marks) => {
      actions[definition.slug] = entry;
      if (markKey !== null && options.proposal !== undefined) {
        marks[markKey] = Math.max(marks[markKey] ?? 0, options.proposal.proposedAt);
      }
    });
    return entry;
  }

  /** Records which control-plane row this local action is published as. */
  async bindActionId(slug: string, actionId: string): Promise<void> {
    const { entries } = await this.load();
    const entry = entries.find((candidate) => candidate.definition.slug === slug);
    if (entry === undefined || entry.actionId === actionId) return;
    await this.write((actions) => {
      actions[slug] = { ...entry, actionId };
    });
  }

  async remove(slug: string): Promise<boolean> {
    const existed = (await this.bySlug(slug)) !== null;
    if (existed) {
      await this.write((actions) => {
        delete actions[slug];
      });
    }
    return existed;
  }

  /** Read-modify-write on the raw map, so entries this version cannot parse are preserved. */
  private async write(
    mutate: (actions: Record<string, unknown>, marks: Record<string, number>) => void,
  ): Promise<void> {
    const raw = await readPrivateFile(this.path);
    let actions: Record<string, unknown> = {};
    let marks: Record<string, number> = {};
    if (raw !== undefined) {
      const file = ActionsFileSchema.safeParse(JSON.parse(raw));
      if (!file.success)
        throw new Error(`${this.path} has an unknown format; refusing to modify it.`);
      actions = { ...file.data.actions };
      marks = { ...file.data.proposalMarks };
    }
    mutate(actions, marks);
    writePrivateFile(
      this.path,
      `${JSON.stringify({ version: 1, actions, proposalMarks: marks }, null, 2)}\n`,
    );
  }
}

export function toApproved(entry: LocalActionEntry): LocalApprovedAction {
  return {
    actionId: entry.actionId ?? "",
    approvalStatus: "approved",
    definition: entry.definition,
  };
}

function describeIssue(issue: z.core.$ZodIssue): string {
  if (issue.code === "unrecognized_keys") {
    return `unknown key ${issue.keys.map((key) => `"${sanitizeInline(key)}"`).join(", ")} (typo? the whole section is ignored until it is fixed)`;
  }
  return `${issue.path.join(".")} ${issue.message}`.trim();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
