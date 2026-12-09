import { chmodSync, existsSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createMeshError } from "@dev-mesh/domain/errors";
import type { ICredentialStore, MeshResult } from "@dev-mesh/domain/repositories";
import { LocalCredentialsSchema, type LocalCredentials } from "@dev-mesh/domain/schemas";

export const CONFIG_DIR_NAME = ".dev-mesh";
export const CREDENTIALS_FILE_NAME = "credentials.json";
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

/** `<home>/.dev-mesh`. `home` comes from `$HOME` so tests and smoke runs can isolate devices. */
export function configDir(home: string): string {
  return join(home, CONFIG_DIR_NAME);
}

export function credentialsPath(home: string): string {
  return join(configDir(home), CREDENTIALS_FILE_NAME);
}

/** Group or other access bits of a Unix mode; always 0 on Windows, where modes are not enforced. */
export function insecureBits(mode: number): number {
  return process.platform === "win32" ? 0 : mode & 0o077;
}

/**
 * Writes `contents` to `path` with mode `0600` without ever exposing it:
 * the temp file is created private, then atomically renamed into place.
 */
export function writePrivateFile(path: string, contents: string): void {
  const dir = join(path, "..");
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const tmp = `${path}.${String(process.pid)}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, contents, { mode: FILE_MODE });
  chmodSync(tmp, FILE_MODE); // umask-proof
  renameSync(tmp, path);
}

/**
 * Reads a JSON file that must be private. Returns `undefined` when absent and
 * throws a descriptive `Error` when group/other can read it.
 */
export async function readPrivateFile(path: string): Promise<string | undefined> {
  if (!existsSync(path)) return undefined;
  const bits = insecureBits(statSync(path).mode);
  if (bits !== 0) {
    const mode = (statSync(path).mode & 0o777).toString(8);
    throw new InsecureFileError(
      `${path} is accessible by other users (mode ${mode}); refusing to use it. Run: chmod 600 ${path}`,
    );
  }
  return readFile(path, "utf8");
}

export class InsecureFileError extends Error {
  override readonly name = "InsecureFileError";
}

/**
 * `ICredentialStore` backed by `<home>/.dev-mesh/credentials.json` (mode `0600`).
 * Refuses to load a file that group or others can read: it holds the
 * `workspaceKey`, the device token and the private keys.
 */
export class FileCredentialStore implements ICredentialStore {
  readonly path: string;

  constructor(home: string) {
    this.path = credentialsPath(home);
  }

  async load(): MeshResult<LocalCredentials | null> {
    let raw: string | undefined;
    try {
      raw = await readPrivateFile(this.path);
    } catch (error) {
      if (error instanceof InsecureFileError) {
        return { data: null, error: createMeshError("UNAUTHORIZED", error.message) };
      }
      throw error;
    }
    if (raw === undefined) return { data: null, error: null };
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return { data: null, error: unreadable(this.path) };
    }
    const parsed = LocalCredentialsSchema.safeParse(json);
    return parsed.success
      ? { data: parsed.data, error: null }
      : { data: null, error: unreadable(this.path) };
  }

  async save(credentials: LocalCredentials): MeshResult<void> {
    const valid = LocalCredentialsSchema.safeParse(credentials);
    if (!valid.success) {
      return {
        data: null,
        error: createMeshError("DECRYPT_FAILED", "Refusing to store invalid credentials."),
      };
    }
    writePrivateFile(this.path, `${JSON.stringify(valid.data, null, 2)}\n`);
    return { data: undefined, error: null };
  }

  async clear(): MeshResult<void> {
    await rm(this.path, { force: true });
    return { data: undefined, error: null };
  }
}

function unreadable(path: string) {
  return createMeshError("DECRYPT_FAILED", `${path} is not valid Dev Mesh credentials.`);
}
