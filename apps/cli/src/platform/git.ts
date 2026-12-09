import { basename } from "node:path";
import type { CommandRunner } from "./process";

export interface GitContext {
  readonly repo?: string;
  readonly branch?: string;
}

/** `owner/name` from an `origin` URL (ssh, scp-like or https); `null` when it does not parse. */
export function repoFromRemote(url: string): string | null {
  const match = /[/:]([^/:]+)\/([^/:]+?)(?:\.git)?\/?$/.exec(url.trim());
  return match ? `${match[1]}/${match[2]}` : null;
}

/** Repo and branch of `cwd`, best effort: outside a git repository both are absent. */
export async function detectGit(run: CommandRunner, cwd: string): Promise<GitContext> {
  const top = await run("git", ["rev-parse", "--show-toplevel"], { cwd });
  if (!top.ok) return {};
  const toplevel = top.stdout.trim();
  const remote = await run("git", ["remote", "get-url", "origin"], { cwd });
  const repo =
    (remote.ok ? repoFromRemote(remote.stdout) : null) ??
    (toplevel.length > 0 ? basename(toplevel) : null);
  // `symbolic-ref` fails on a detached HEAD, where there is no branch to report.
  const head = await run("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd });
  const branch = head.ok ? head.stdout.trim() : "";
  return {
    ...(repo !== null && repo.length > 0 ? { repo } : {}),
    ...(branch.length > 0 ? { branch } : {}),
  };
}
