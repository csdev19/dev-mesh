import {
  SECRET_INBOX_TTL_MS,
  isSecretConfirmationRequired,
  sendInboxItem,
  type SendInboxItemInput,
} from "@dev-mesh/application";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { formatDuration, parseDuration } from "../duration";
import {
  EXIT_FAILURE,
  EXIT_OK,
  hasFlag,
  openSession,
  reportError,
  stringFlag,
  usageError,
} from "./common";
import { isYes } from "./pair";

/**
 * `dev-mesh clip [--tag <project>] [--ttl <duration>] [--force]`
 *
 * Sends ONE thing, once, on demand (ADR 0008): piped stdin when there is one,
 * otherwise the current system clipboard. Nothing watches the clipboard.
 *
 * The text is classified and scanned for secrets locally, then encrypted with
 * the workspace key; the control plane only ever sees ciphertext and `kind`.
 * A secret needs a human `y` (or `--force`) and, unless `--ttl` says otherwise,
 * lives for two minutes. Neither the text nor a secret value is ever printed.
 */
export async function clipCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  if (args.positionals.length > 0) {
    return usageError(ctx, "clip takes no arguments; pipe text in or copy it first");
  }
  const ttlFlag = stringFlag(args, "ttl");
  let ttlMs: number | undefined;
  if (ttlFlag !== undefined) {
    const parsed = parseDuration(ttlFlag);
    if (parsed === null) {
      return usageError(ctx, `Invalid --ttl "${ttlFlag}"; use e.g. 30s, 2m, 1h or 7d (max 30d).`);
    }
    ttlMs = parsed;
  }
  const tag = stringFlag(args, "tag");
  if (tag !== undefined && (tag.trim() === "" || tag.length > 64)) {
    return usageError(ctx, "--tag must be 1 to 64 characters");
  }

  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  const { credentials, plane } = session;

  const read = await readSource(ctx);
  if (typeof read === "number") return read;
  const text = read.replace(/(?:\r?\n)+$/, "");
  if (text.trim() === "") return usageError(ctx, "Nothing to send: the text is empty.");

  const git = await ctx.platform.git(ctx.platform.cwd());
  const input: SendInboxItemInput = {
    credentials,
    text,
    // `--tag` names the project and replaces the detected repo. It travels
    // inside the ciphertext, not in the server's plaintext `projectTag` column.
    ...(tag !== undefined ? { repo: tag } : git.repo !== undefined ? { repo: git.repo } : {}),
    ...(git.branch !== undefined ? { branch: git.branch } : {}),
    sourceHost: ctx.hostProfile().name,
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    itemId: `clip-${crypto.randomUUID()}`,
    confirmed: hasFlag(args, "force"),
  };
  const deps = { inbox: plane, now: ctx.now };

  let sent = await sendInboxItem(deps, input);
  if (sent.error && isSecretConfirmationRequired(sent.error)) {
    const kinds = sent.error.matches.join(", ");
    const lifetime = formatDuration(ttlMs ?? SECRET_INBOX_TTL_MS);
    ctx.io.err(
      `This looks like a secret (${kinds}). It will be encrypted, and auto-deleted after ${lifetime}.`,
    );
    const answer = await ctx.io.prompt("Send it anyway? [y/N] ");
    if (!isYes(answer)) {
      ctx.io.out("Not sent. Use --force to skip this question.");
      return EXIT_FAILURE;
    }
    sent = await sendInboxItem(deps, { ...input, confirmed: true });
  }
  if (sent.error) return reportError(ctx, sent.error);

  const item = sent.data;
  const where =
    item.kind === "localhost_url" && item.port !== undefined ? ` (port ${String(item.port)})` : "";
  ctx.io.out(`Sent a ${item.kind}${where} to the Mesh Inbox. id ${item.id}`);
  ctx.io.out(`Expires in ${formatDuration(item.ttlMs)}.`);
  if (item.hasSecret) {
    ctx.io.out(`Secret kinds detected: ${item.matches.join(", ")}. Values are never displayed.`);
  }
  return EXIT_OK;
}

/** Piped stdin wins; otherwise the clipboard. Returns an exit code on failure. */
async function readSource(ctx: CliContext): Promise<string | number> {
  const piped = await ctx.platform.readStdin();
  if (piped !== null) return piped;
  const clip = await ctx.platform.clipboard.read();
  if (clip.error !== null) {
    ctx.io.err(`error: ${clip.error}`);
    return EXIT_FAILURE;
  }
  return clip.data;
}
