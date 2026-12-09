import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { LocalCredentialsSchema, type LocalCredentials } from "@dev-mesh/domain/schemas";

export const CONFIG_DIR_NAME = ".dev-mesh";
export const CREDENTIALS_FILE_NAME = "credentials.json";
export const POLICY_FILE_NAME = "mcp-policy.json";

/**
 * The folder that holds `.dev-mesh/`. `$DEV_MESH_HOME` wins (the CLI itself only
 * reads `$HOME`, so point both at the same folder to share one identity), then
 * `$HOME`, then the OS home.
 */
export function resolveHome(env: Readonly<Record<string, string | undefined>>): string {
  const override = env.DEV_MESH_HOME;
  if (override !== undefined && override.length > 0) return override;
  return env.HOME !== undefined && env.HOME.length > 0 ? env.HOME : homedir();
}

export function configDir(home: string): string {
  return join(home, CONFIG_DIR_NAME);
}

export function credentialsPath(home: string): string {
  return join(configDir(home), CREDENTIALS_FILE_NAME);
}

export function policyPath(home: string): string {
  return join(configDir(home), POLICY_FILE_NAME);
}

/** Group or other access bits of a Unix mode; always 0 on Windows, where modes are not enforced. */
function insecureBits(mode: number, mask: number): number {
  return process.platform === "win32" ? 0 : mode & mask;
}

/** Reads a file the user keeps private. `undefined` when absent; throws on loose permissions. */
export function readOwnerOnlyFile(path: string, mask = 0o077): string | undefined {
  if (!existsSync(path)) return undefined;
  const mode = statSync(path).mode;
  if (insecureBits(mode, mask) !== 0) {
    throw new Error(
      `${path} has mode ${(mode & 0o777).toString(8)}, which lets other users access it; refusing to use it. Run: chmod 600 ${path}`,
    );
  }
  return readFileSync(path, "utf8");
}

export type CredentialsResult =
  | { readonly ok: true; readonly credentials: LocalCredentials }
  | { readonly ok: false; readonly message: string };

/**
 * Loads `<home>/.dev-mesh/credentials.json` with the CLI's rules: the file must
 * not be readable by group or others, and must parse as `LocalCredentials`
 * (which also enforces the Convex URL policy). The message never echoes contents.
 */
export function loadCredentials(home: string): CredentialsResult {
  const path = credentialsPath(home);
  let raw: string | undefined;
  try {
    raw = readOwnerOnlyFile(path);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "unreadable" };
  }
  if (raw === undefined) {
    return {
      ok: false,
      message: `No Dev Mesh credentials at ${path}. Pair this machine first with \`dev-mesh init\` or \`dev-mesh join\`.`,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, message: `${path} is not valid Dev Mesh credentials.` };
  }
  const parsed = LocalCredentialsSchema.safeParse(json);
  return parsed.success
    ? { ok: true, credentials: parsed.data }
    : { ok: false, message: `${path} is not valid Dev Mesh credentials.` };
}
