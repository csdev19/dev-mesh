import { canonicalJson, sha256Hex } from "@dev-mesh/crypto";
import {
  neutralizeUnsafeText,
  normalizeAbsolutePath,
  substitutePlaceholders,
  validateActionSpec,
  validateParamValue,
  type ActionSpec,
} from "@dev-mesh/domain/schemas";
import { invalid, ok, type AppResult } from "./shared";

/** Domain separation of the version hash from every other SHA-256 in the system. */
const VERSION_HASH_DOMAIN = "dev-mesh/action-version/v1\n";

/**
 * `versionHash` of the host-approvable part of an action: canonical SHA-256
 * over `{ executable, argsTemplate, paramsSchema, cwd, timeoutMs }`. Optional
 * parameter fields are normalised (`allowLeadingDash` absent equals `false`)
 * and parameters are ordered by name, so the hash does not depend on key or
 * declaration order. Labels, descriptions and presets are NOT covered:
 * changing them never needs re-approval.
 */
export async function computeActionVersionHash(spec: ActionSpec): Promise<string> {
  const paramsSchema = [...spec.paramsSchema]
    .map((param) => ({
      name: param.name,
      pattern: param.pattern,
      required: param.required,
      defaultValue: param.defaultValue ?? null,
      maxLength: param.maxLength ?? null,
      allowLeadingDash: param.allowLeadingDash === true,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return sha256Hex(
    VERSION_HASH_DOMAIN +
      canonicalJson({
        executable: spec.executable,
        argsTemplate: [...spec.argsTemplate],
        paramsSchema,
        cwd: spec.cwd,
        timeoutMs: spec.timeoutMs,
      }),
  );
}

/** What the runner passes to `Bun.spawn([executable, ...argv], { cwd })`. Never a shell string. */
export interface ResolvedActionCommand {
  readonly executable: string;
  readonly argv: string[];
  /** Lexically normalised absolute path. */
  readonly cwd: string;
  /** Effective value of every declared parameter (supplied or default); this is what gets signed. */
  readonly params: Record<string, string>;
}

/**
 * Validates `params` against the definition and substitutes `{{name}}` inside
 * individual argv elements. No shell is involved anywhere: the result is an
 * executable plus an argv array.
 *
 * Rejects: a malformed or unsafe definition (executable with whitespace or
 * metacharacters, undeclared placeholders, unsafe patterns), unknown params,
 * missing required params, and any value that is over-long, holds a control
 * character (`\0`, `\n`, `\r`, ...), starts with `-` (unless the param sets
 * `allowLeadingDash`) or does not match `^(?:pattern)$`. Substitution is a
 * single pass: a value containing `{{other}}` is inserted literally.
 */
export function resolveActionArgv(
  def: ActionSpec,
  params: Readonly<Record<string, unknown>>,
): AppResult<ResolvedActionCommand> {
  const problems = validateActionSpec(def);
  if (problems.length > 0) return invalid(`Invalid action definition: ${problems.join(" ")}`);
  const cwd = normalizeAbsolutePath(def.cwd);
  if (cwd === null) return invalid("Invalid action definition: cwd is not a clean absolute path.");

  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return invalid("Parameters must be an object of strings.");
  }
  const declared = new Set(def.paramsSchema.map((param) => param.name));
  for (const key of Object.keys(params)) {
    if (!declared.has(key))
      return invalid(`Unknown parameter "${neutralizeUnsafeText(key).slice(0, 64)}".`);
  }

  const values = new Map<string, string>();
  for (const param of def.paramsSchema) {
    const supplied = Object.hasOwn(params, param.name);
    if (!supplied && param.required) return invalid(`Missing required parameter "${param.name}".`);
    const value = supplied ? params[param.name] : param.defaultValue;
    const issue = validateParamValue(param, value);
    if (issue !== null) return invalid(issue);
    values.set(param.name, value as string);
  }

  return ok({
    executable: def.executable,
    argv: def.argsTemplate.map((element) => substitutePlaceholders(element, values)),
    cwd,
    params: Object.fromEntries(values),
  });
}
