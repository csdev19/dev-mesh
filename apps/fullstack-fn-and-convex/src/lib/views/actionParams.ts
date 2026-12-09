import { validateParamValue, type ActionParam } from "@dev-mesh/domain/schemas";

/** One parameter as the form renders it. */
export interface ParamFieldView {
  readonly name: string;
  readonly required: boolean;
  /** The pattern as declared; the runner applies it as `^(?:pattern)$`. */
  readonly pattern: string;
  readonly maxLength: number | undefined;
  readonly allowLeadingDash: boolean;
  readonly defaultValue: string | undefined;
  /** What the person is told about the accepted values, in one line. */
  readonly hint: string;
}

export function describeParam(param: ActionParam): ParamFieldView {
  const parts = [`Allowed: ^(?:${param.pattern})$`];
  if (param.maxLength !== undefined) parts.push(`max ${param.maxLength} characters`);
  if (param.allowLeadingDash !== true) parts.push("must not start with -");
  if (!param.required) {
    parts.push(
      param.defaultValue === undefined
        ? "optional"
        : `optional, defaults to ${JSON.stringify(param.defaultValue)}`,
    );
  }
  return {
    name: param.name,
    required: param.required,
    pattern: param.pattern,
    maxLength: param.maxLength,
    allowLeadingDash: param.allowLeadingDash === true,
    defaultValue: param.defaultValue,
    hint: parts.join("; "),
  };
}

/** What the form starts with: each parameter's declared default, otherwise empty. */
export function initialParamValues(params: readonly ActionParam[]): Record<string, string> {
  return Object.fromEntries(params.map((param) => [param.name, param.defaultValue ?? ""]));
}

export interface ParamFormState {
  /** Error per parameter name; absent when the value is acceptable. */
  readonly errors: Readonly<Record<string, string>>;
  /** What would be signed: every filled-in value, verbatim (never trimmed or rewritten). */
  readonly params: Readonly<Record<string, string>>;
  readonly valid: boolean;
}

/**
 * Live validation with the SAME rule the runner applies (`validateParamValue`
 * from the domain package): length, control characters, a leading dash, then the
 * declared pattern. An empty optional field is left out so the declared default
 * applies; everything else, including an empty required field, goes through the
 * rule unchanged. There is no other way to supply a value: the signed run only
 * ever holds declared parameters.
 */
export function evaluateParamForm(
  params: readonly ActionParam[],
  values: Readonly<Record<string, string>>,
): ParamFormState {
  const errors: Record<string, string> = {};
  const supplied: Record<string, string> = {};
  for (const param of params) {
    const value = Object.hasOwn(values, param.name) ? (values[param.name] as string) : "";
    if (value === "" && !param.required) continue;
    const issue = validateParamValue(param, value);
    if (issue !== null) {
      errors[param.name] = value === "" ? "Required." : issue;
      continue;
    }
    supplied[param.name] = value;
  }
  return { errors, params: supplied, valid: Object.keys(errors).length === 0 };
}
