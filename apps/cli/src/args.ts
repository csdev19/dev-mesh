export interface ParsedArgs {
  readonly command: string | undefined;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
  /** Every value of a repeatable flag (`--param a=1 --param b=2`), in order. */
  readonly lists: ReadonlyMap<string, readonly string[]>;
}

export type ArgsResult =
  | { readonly data: ParsedArgs; readonly error: null }
  | { readonly data: null; readonly error: string };

/** Flags that take a value; everything else is a boolean switch. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "convex",
  "name",
  "workspace",
  "role",
  "tag",
  "ttl",
  "limit",
  "exe",
  "cwd",
  "timeout",
  "label",
  "description",
  "json",
  "trust-owners",
  "max-runs",
  "path",
  // Repeatable:
  "arg",
  "var",
  "optional",
  "default",
  "param",
  "allow-cwd",
  "deny-cwd",
]);
/** Value flags that may appear more than once; see {@link ParsedArgs.lists}. */
const REPEATABLE_FLAGS: ReadonlySet<string> = new Set([
  "arg",
  "var",
  "optional",
  "default",
  "param",
  "allow-cwd",
  "deny-cwd",
]);
const SWITCH_FLAGS: ReadonlySet<string> = new Set([
  "qr",
  "no-qr",
  "force",
  "rotate",
  "help",
  "h",
  "stdout",
  "wait",
  "allow-privileged",
  "local",
  "all",
]);

/**
 * Minimal argv parser: `<command> [positionals] [--flag value | --flag=value | --switch]`.
 * Unknown flags are errors so a typo like `--convx` never silently falls back to a default.
 */
export function parseArgs(argv: readonly string[]): ArgsResult {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  const lists = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === "-h") {
      flags.set("help", true);
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const [rawName = "", inline] = token.slice(2).split(/=(.*)/s, 2);
    if (VALUE_FLAGS.has(rawName)) {
      const value = inline ?? argv[index + 1];
      if (value === undefined || (inline === undefined && value.startsWith("--"))) {
        return { data: null, error: `Flag --${rawName} needs a value` };
      }
      if (inline === undefined) index += 1;
      flags.set(rawName, value);
      if (REPEATABLE_FLAGS.has(rawName)) lists.set(rawName, [...(lists.get(rawName) ?? []), value]);
    } else if (SWITCH_FLAGS.has(rawName) && inline === undefined) {
      flags.set(rawName, true);
    } else {
      return { data: null, error: `Unknown flag: --${rawName}` };
    }
  }
  const [command, ...rest] = positionals;
  return { data: { command, positionals: rest, flags, lists }, error: null };
}

export function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function hasFlag(args: ParsedArgs, name: string): boolean {
  return args.flags.has(name);
}

export function listFlag(args: ParsedArgs, name: string): readonly string[] {
  return args.lists.get(name) ?? [];
}
