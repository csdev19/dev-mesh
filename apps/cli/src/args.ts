export interface ParsedArgs {
  readonly command: string | undefined;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | true>;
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
]);
const SWITCH_FLAGS: ReadonlySet<string> = new Set([
  "qr",
  "no-qr",
  "force",
  "rotate",
  "help",
  "h",
  "stdout",
]);

/**
 * Minimal argv parser: `<command> [positionals] [--flag value | --flag=value | --switch]`.
 * Unknown flags are errors so a typo like `--convx` never silently falls back to a default.
 */
export function parseArgs(argv: readonly string[]): ArgsResult {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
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
    } else if (SWITCH_FLAGS.has(rawName) && inline === undefined) {
      flags.set(rawName, true);
    } else {
      return { data: null, error: `Unknown flag: --${rawName}` };
    }
  }
  const [command, ...rest] = positionals;
  return { data: { command, positionals: rest, flags }, error: null };
}

export function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

export function hasFlag(args: ParsedArgs, name: string): boolean {
  return args.flags.has(name);
}
