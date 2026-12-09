/**
 * Pure validation rules for declared actions (ADR 0009). Everything that
 * decides whether a definition, a parameter value or a working directory is
 * safe lives here, so the schemas, the argv resolver and the runner verifier
 * apply the exact same rule.
 */

/** `{{name}}` placeholders and declared parameter names share this grammar. */
export const ACTION_PARAM_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const PLACEHOLDER_PATTERN = /\{\{([A-Za-z][A-Za-z0-9_]{0,31})\}\}/g;

/**
 * Binary name or path. ASCII only, so Unicode look-alikes (Cyrillic `а`,
 * fullwidth `／`) and every shell metacharacter, quote, space and `{{` are
 * refused. The executable is static: it never contains a placeholder.
 */
export const ACTION_EXECUTABLE_PATTERN = /^[A-Za-z0-9._+/-]{1,256}$/;

export const MAX_ACTION_PARAMS = 16;
export const MAX_ACTION_ARGS = 64;
export const MAX_ACTION_ARG_LENGTH = 1024;
export const MAX_ACTION_PRESETS = 32;
/** Upper bound for any parameter value, whatever the definition says. */
export const MAX_ACTION_PARAM_VALUE_LENGTH = 1024;
export const MAX_ACTION_PARAM_PATTERN_LENGTH = 256;
export const MAX_ACTION_PATH_LENGTH = 1024;
/** Polynomial-backtracking cap: more unbounded quantifiers than this is refused. */
export const MAX_UNBOUNDED_QUANTIFIERS = 2;
/** A value is capped to this length before its pattern runs when `maxLength` is unset. */
export const DEFAULT_ACTION_PARAM_VALUE_LENGTH = 256;
export const DEFAULT_ACTION_TIMEOUT_MS = 120_000;
export const MAX_ACTION_TIMEOUT_MS = 3_600_000;

/**
 * C0 controls (`\0`, `\n`, `\r`, tab...), DEL, C1 controls (incl. U+009B CSI and
 * U+009D OSC), Unicode line breaks, and bidirectional formatting controls
 * (U+200E/F, U+061C, U+202A-202E, U+2066-2069) that reorder how text is shown.
 */
const FORBIDDEN_VALUE_CHARS =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/**
 * True when `text` holds a control, line-break or bidi character. Every
 * human-facing or terminal-facing string of a definition (labels, slugs,
 * templates, patterns, defaults, cwd) must pass this: the control plane is
 * untrusted, and these strings reach terminals before any signature check.
 */
export function hasUnsafeTextChars(text: string): boolean {
  return FORBIDDEN_VALUE_CHARS.test(text);
}

const FORBIDDEN_NO_LAYOUT_CHARS =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Replaces every control, line-break and bidi character by a visible
 * `\u{hex}` escape (never drops one). With `keepLayout`, newline and tab stay,
 * for multi-line text. Use it before an untrusted string enters a message.
 */
export function neutralizeUnsafeText(text: string, keepLayout = false): string {
  const pattern = keepLayout
    ? FORBIDDEN_NO_LAYOUT_CHARS
    : new RegExp(FORBIDDEN_VALUE_CHARS.source, "g");
  return text.replace(pattern, (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`);
}

/** Minimal structural shape the rules need; satisfied by `ActionParam`. */
export interface ActionParamRule {
  readonly name: string;
  readonly pattern: string;
  readonly required: boolean;
  readonly defaultValue?: string | undefined;
  readonly maxLength?: number | undefined;
  readonly allowLeadingDash?: boolean | undefined;
}

export interface ActionSpecRule {
  readonly executable: string;
  readonly argsTemplate: readonly string[];
  readonly paramsSchema: readonly ActionParamRule[];
  readonly cwd: string;
  readonly timeoutMs: number;
}

/** Names of the `{{placeholders}}` used by one template element, in order. */
export function placeholdersOf(element: string): string[] {
  return [...element.matchAll(PLACEHOLDER_PATTERN)].map((match) => match[1] as string);
}

/** True when `{{` or `}}` survives after removing every well-formed placeholder. */
function hasMalformedPlaceholder(element: string): boolean {
  const rest = element.replace(PLACEHOLDER_PATTERN, "");
  return rest.includes("{{") || rest.includes("}}");
}

/**
 * Conservative ReDoS guard for a parameter pattern. Rejects back-references,
 * look-around and quantified groups whose body holds an alternation, a
 * quantifier or another group (`(a+)+`, `(a|aa)*`, `((a))+`), and patterns with
 * more than {@link MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers (`*`, `+`,
 * `{n,}`): `[a-z]*[a-z]*[a-z]*[a-z]*!` backtracks polynomially on long input.
 * Plain classes, literals and simple quantified groups such as `(ab)+` stay allowed.
 */
export function isPatternSafe(pattern: string): boolean {
  if (/\\[1-9]|\\k</.test(pattern)) return false;
  const complexStack: boolean[] = [];
  let inClass = false;
  let unbounded = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern.charAt(i);
    if (char === "\\") {
      i += 1;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") {
      inClass = true;
    } else if (char === "(") {
      // Only plain `(...)` and non-capturing `(?:...)` groups; look-around and
      // named groups are refused.
      if (pattern.charAt(i + 1) === "?" && pattern.charAt(i + 2) !== ":") return false;
      if (complexStack.length > 0) complexStack[complexStack.length - 1] = true;
      complexStack.push(false);
    } else if (char === ")") {
      const complex = complexStack.pop();
      if (complex === undefined) return false;
      const next = pattern.charAt(i + 1);
      if (complex && (next === "+" || next === "*" || next === "{")) return false;
    } else if (char === "|" || char === "+" || char === "*" || char === "{") {
      if (complexStack.length > 0) complexStack[complexStack.length - 1] = true;
      if (char === "+" || char === "*") {
        // `a+?` and `a*?` are one quantifier; the lazy marker is not a second.
        unbounded += 1;
      } else if (char === "{" && /^\{\d+,\}/.test(pattern.slice(i))) {
        unbounded += 1;
      }
    }
  }
  return complexStack.length === 0 && !inClass && unbounded <= MAX_UNBOUNDED_QUANTIFIERS;
}

/**
 * Compiles a parameter pattern as `^(?:pattern)$`. Returns `null` for a
 * pattern that does not compile on its own (this also stops `a)|(?:b` from
 * breaking out of the anchors), is too long, or fails {@link isPatternSafe}.
 */
export function compileParamPattern(pattern: string): RegExp | null {
  if (pattern.length === 0 || pattern.length > MAX_ACTION_PARAM_PATTERN_LENGTH) return null;
  if (hasUnsafeTextChars(pattern)) return null;
  if (!isPatternSafe(pattern)) return null;
  try {
    new RegExp(pattern);
    return new RegExp(`^(?:${pattern})$`);
  } catch {
    return null;
  }
}

/**
 * Why a value is unacceptable for a parameter, or `null` when it is fine.
 * Order matters: length first, so a huge value never reaches the regex engine.
 */
export function validateParamValue(param: ActionParamRule, value: unknown): string | null {
  const name = neutralizeUnsafeText(param.name);
  if (typeof value !== "string") return `Parameter "${name}" must be a string.`;
  const limit = Math.min(
    param.maxLength ?? DEFAULT_ACTION_PARAM_VALUE_LENGTH,
    MAX_ACTION_PARAM_VALUE_LENGTH,
  );
  if (value.length > limit) return `Parameter "${name}" is longer than ${limit} characters.`;
  if (FORBIDDEN_VALUE_CHARS.test(value)) {
    return `Parameter "${name}" contains a control character.`;
  }
  if (value.startsWith("-") && param.allowLeadingDash !== true) {
    return `Parameter "${name}" must not start with "-".`;
  }
  const regex = compileParamPattern(param.pattern);
  if (regex === null) return `Parameter "${name}" declares an unusable pattern.`;
  if (!regex.test(value)) return `Parameter "${name}" does not match its pattern.`;
  return null;
}

/**
 * Lexical absolute-path normalisation. Accepts `/posix/paths` and `C:\drive`
 * paths; returns `/a/b` or `C:/a/b`. `..` anywhere is refused (never
 * resolved), as are relative paths, backslashes in POSIX paths, control
 * characters and over-long input. Symlinks are NOT resolved: this is a pure
 * string check, callers that can touch the filesystem must also `realpath`.
 */
export function normalizeAbsolutePath(input: string): string | null {
  if (input.length === 0 || input.length > MAX_ACTION_PATH_LENGTH) return null;
  if (FORBIDDEN_VALUE_CHARS.test(input)) return null;
  let root: string;
  let rest: string;
  if (input.startsWith("/")) {
    if (input.includes("\\")) return null;
    root = "";
    rest = input;
  } else if (/^[A-Za-z]:[\\/]/.test(input)) {
    root = input.slice(0, 2);
    rest = input.slice(2).replaceAll("\\", "/");
  } else {
    return null;
  }
  const kept: string[] = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") return null;
    kept.push(segment);
  }
  return `${root}/${kept.join("/")}`;
}

/** True for `/` and `C:/` after normalisation. */
export function isRootPath(normalized: string): boolean {
  return normalized === "/" || /^[A-Za-z]:\/$/.test(normalized);
}

/**
 * Is `cwd` equal to, or inside, one of the allowed prefixes? Both sides are
 * normalised; an unusable `cwd` or prefix never matches. Comparison is on
 * whole path segments (`/work/app-evil` is not inside `/work/app`).
 */
export function isCwdAllowed(cwd: string, allowedPrefixes: readonly string[]): boolean {
  const normalized = normalizeAbsolutePath(cwd);
  if (normalized === null) return false;
  for (const prefix of allowedPrefixes) {
    const base = normalizeAbsolutePath(prefix);
    if (base === null || isRootPath(base)) continue;
    if (normalized === base || normalized.startsWith(`${base}/`)) return true;
  }
  return false;
}

/**
 * Structural problems of an execution spec, or `[]` when it is safe. This is
 * the single source of truth behind `ActionSpecSchema` and the argv resolver.
 */
export function validateActionSpec(spec: ActionSpecRule): string[] {
  const problems: string[] = [];
  if (!ACTION_EXECUTABLE_PATTERN.test(spec.executable) || spec.executable.startsWith("-")) {
    problems.push("executable must be ASCII [A-Za-z0-9._+/-] and must not start with '-'.");
  }
  if (normalizeAbsolutePath(spec.cwd) === null) {
    problems.push("cwd must be a lexically clean absolute path without '..'.");
  }
  const declared = new Map<string, ActionParamRule>();
  for (const param of spec.paramsSchema) {
    const shown = neutralizeUnsafeText(param.name);
    if (!ACTION_PARAM_NAME_PATTERN.test(param.name)) {
      problems.push(`parameter name "${shown}" is invalid.`);
    }
    if (declared.has(param.name)) problems.push(`parameter "${shown}" is declared twice.`);
    declared.set(param.name, param);
    if (compileParamPattern(param.pattern) === null) {
      problems.push(`parameter "${shown}" has an unusable or unsafe pattern.`);
    }
    if (!param.required && param.defaultValue === undefined) {
      problems.push(`optional parameter "${shown}" needs a defaultValue.`);
    }
    if (param.defaultValue !== undefined) {
      const issue = validateParamValue(param, param.defaultValue);
      if (issue !== null) problems.push(`defaultValue: ${issue}`);
    }
  }
  spec.argsTemplate.forEach((element, index) => {
    if (hasUnsafeTextChars(element)) {
      problems.push(`argsTemplate[${index}] contains a control or bidi character.`);
    }
    if (hasMalformedPlaceholder(element)) {
      problems.push(`argsTemplate[${index}] has a malformed placeholder.`);
    }
    for (const name of placeholdersOf(element)) {
      if (!declared.has(name))
        problems.push(`argsTemplate[${index}] uses undeclared "{{${name}}}".`);
    }
  });
  return problems;
}

/** Replaces `{{name}}` in one element in a single pass; values are never re-scanned. */
export function substitutePlaceholders(
  element: string,
  values: ReadonlyMap<string, string>,
): string {
  return element.replace(PLACEHOLDER_PATTERN, (_match, name: string) => values.get(name) ?? "");
}
