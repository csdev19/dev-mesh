import {
  ActionDefinitionSchema,
  type ActionDefinition,
  type ActionRecord,
} from "@dev-mesh/domain/schemas";

/** The fields the remote edit drawer changes; everything else is carried over untouched. */
export interface EditDraft {
  readonly label: string;
  readonly description: string;
  readonly executable: string;
  /** One argv element per line; blank lines are ignored. May hold `{{param}}` placeholders. */
  readonly argsText: string;
  readonly cwd: string;
  /** Whole seconds. */
  readonly timeoutSeconds: string;
}

export function draftFromAction(action: ActionRecord): EditDraft {
  return {
    label: action.label,
    description: action.description ?? "",
    executable: action.executable,
    argsText: action.argsTemplate.join("\n"),
    cwd: action.cwd,
    timeoutSeconds: String(Math.round(action.timeoutMs / 1000)),
  };
}

export type EditBuild =
  | { readonly ok: true; readonly definition: ActionDefinition }
  | { readonly ok: false; readonly errors: readonly string[] };

/**
 * The edited definition, validated with the schema the control plane and the
 * runner use (`ActionDefinitionSchema`: executable charset, absolute clean cwd,
 * declared placeholders, bounds). The parameter schema, presets, slug and project
 * tag are carried over: this drawer edits the command, not the parameters.
 */
export function buildEditedDefinition(action: ActionRecord, draft: EditDraft): EditBuild {
  const seconds = draft.timeoutSeconds.trim();
  if (!/^\d+$/.test(seconds)) {
    return { ok: false, errors: ["Timeout must be a whole number of seconds."] };
  }
  const parsed = ActionDefinitionSchema.safeParse({
    slug: action.slug,
    label: draft.label,
    ...(draft.description.trim() === "" ? {} : { description: draft.description }),
    ...(action.projectTag === undefined ? {} : { projectTag: action.projectTag }),
    executable: draft.executable,
    argsTemplate: draft.argsText.split("\n").filter((line) => line !== ""),
    paramsSchema: action.paramsSchema,
    cwd: draft.cwd,
    timeoutMs: Number(seconds) * 1000,
    presets: action.presets,
  });
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map((issue) => {
        const field = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
        return `${field}${issue.message}`;
      }),
    };
  }
  return { ok: true, definition: parsed.data };
}

/**
 * True when the edit changes anything the host must approve (executable,
 * arguments, parameter schema, working directory, timeout), so the action will
 * wait in `pending_approval`. Mirrors what `versionHash` covers; the control
 * plane makes the real decision from the hash. A label or description edit
 * returns false and keeps the action's current status.
 */
export function requiresHostApproval(action: ActionRecord, definition: ActionDefinition): boolean {
  return (
    action.executable !== definition.executable ||
    action.cwd !== definition.cwd ||
    action.timeoutMs !== definition.timeoutMs ||
    action.argsTemplate.length !== definition.argsTemplate.length ||
    action.argsTemplate.some((arg, index) => arg !== definition.argsTemplate[index])
  );
}

export function approvalCommandHint(hostName: string): string {
  return `The edit is not applied until ${hostName} approves it: run \`dev-mesh approve\` on ${hostName}. Until then the action will not run.`;
}
