import {
  listInboxItems,
  removeInboxItem,
  toggleInboxItemPin,
  type InboxItemView,
} from "@dev-mesh/application";
import { scanSecrets } from "@dev-mesh/domain/classifiers";
import type { ParsedArgs } from "../args";
import type { CliContext } from "../context";
import { formatDuration } from "../duration";
import {
  EXIT_FAILURE,
  EXIT_OK,
  deviceAuth,
  hasFlag,
  openSession,
  reportError,
  stringFlag,
  usageError,
  type Session,
} from "./common";

const MAX_PAGES = 5;
const PREVIEW_CHARS = 100;

/**
 * Terminal escape sequences from another device's text must never reach this
 * terminal: strip every control character before printing anything decrypted.
 */
export function sanitizeForTerminal(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const control = code <= 0x1f || (code >= 0x7f && code <= 0x9f);
    out += control ? " " : char;
  }
  return out.replace(/ {2,}/g, " ").trim();
}

function describeUnreadable(item: Extract<InboxItemView, { readable: false }>, held: number) {
  switch (item.reason) {
    case "unknown_key_version":
      return `encrypted under key version ${String(item.keyVersion)}; this device holds version ${String(held)}`;
    case "decrypt_failed":
      return "could not be decrypted (wrong key or tampered)";
    default:
      return "decrypted, but the payload is malformed";
  }
}

function preview(item: Extract<InboxItemView, { readable: true }>, index: number): string {
  const secrets = scanSecrets(item.payload.text);
  if (secrets.hasSecret) {
    return `[hidden: looks like ${secrets.matches.join(", ")}; run "dev-mesh inbox copy ${String(index)}"]`;
  }
  const line = sanitizeForTerminal(item.payload.text);
  return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line;
}

function age(ms: number): string {
  return `${formatDuration(Math.max(0, ms))} ago`;
}

/**
 * `dev-mesh inbox [--limit <n>]` lists recent items, decrypted locally.
 * `dev-mesh inbox copy|pin|rm <id|index> [--stdout]` acts on one of them.
 * `<index>` is the 1-based number from the last listing (newest first), which
 * moves when new items arrive; an id (or a unique prefix of 6+ characters) does not.
 */
export async function inboxCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [action, target, ...extra] = args.positionals;
  if (action === undefined || action === "list") return listCommand(args, ctx);
  if (action !== "copy" && action !== "pin" && action !== "rm") {
    return usageError(ctx, `unknown inbox action "${action}"; use copy, pin or rm`);
  }
  if (target === undefined || extra.length > 0) {
    return usageError(ctx, `usage: dev-mesh inbox ${action} <id|index>`);
  }
  const session = await openSession(ctx);
  if (typeof session === "number") return session;
  return action === "copy"
    ? copyCommand(args, ctx, session, target)
    : itemActionCommand(ctx, session, action, target);
}

async function fetchPage(session: Session, cursor?: string, limit?: number) {
  return listInboxItems(
    { inbox: session.plane },
    {
      credentials: session.credentials,
      ...(cursor !== undefined ? { cursor } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
  );
}

async function listCommand(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const limitFlag = stringFlag(args, "limit");
  const limit = limitFlag === undefined ? undefined : Number(limitFlag);
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1)) {
    return usageError(ctx, "--limit must be a positive integer");
  }
  const session = await openSession(ctx);
  if (typeof session === "number") return session;

  const page = await fetchPage(session, undefined, limit ?? 20);
  if (page.error) return reportError(ctx, page.error);
  const items = page.data.items;
  if (items.length === 0) {
    ctx.io.out("The inbox is empty. Send something with `dev-mesh clip`.");
    return EXIT_OK;
  }

  // Source device names are a convenience: a failure here never hides the items.
  const devices = await session.plane.listDevices(await deviceAuth(session.credentials));
  const names = new Map((devices.data ?? []).map((device) => [device.id, device.name]));

  const now = ctx.now();
  ctx.io.out(`Mesh Inbox, newest first (${String(items.length)} shown):`);
  items.forEach((item, position) => {
    const index = position + 1;
    const source = item.sourceDeviceId ? (names.get(item.sourceDeviceId) ?? "unknown device") : "-";
    const expiry = item.pinned
      ? "pinned"
      : item.expiresAt !== undefined
        ? `expires in ${formatDuration(item.expiresAt - now)}`
        : "no expiry";
    ctx.io.out(
      `${String(index).padStart(2)}  ${item.id}  ${item.kind}  ${age(now - item.createdAt)}  from ${source}  ${expiry}`,
    );
    if (!item.readable) {
      ctx.io.out(`    [unreadable: ${describeUnreadable(item, session.credentials.keyVersion)}]`);
      return;
    }
    const context = [item.payload.repo, item.payload.branch].filter(Boolean).join("@");
    ctx.io.out(`    ${preview(item, index)}`);
    if (context !== "") ctx.io.out(`    ${sanitizeForTerminal(context)}`);
  });
  if (page.data.nextCursor !== undefined) {
    ctx.io.out("More items exist; raise --limit (max 50).");
  }
  return EXIT_OK;
}

type Located =
  | { readonly kind: "item"; readonly item: InboxItemView }
  | { readonly kind: "id"; readonly id: string };

/** Resolves `<index>` or `<id|prefix>` against the newest pages. */
async function locate(
  ctx: CliContext,
  session: Session,
  target: string,
): Promise<Located | number> {
  const isIndex = /^\d{1,3}$/.test(target);
  const all: InboxItemView[] = [];
  let cursor: string | undefined;
  for (let pageNo = 0; pageNo < MAX_PAGES; pageNo += 1) {
    const page = await fetchPage(session, cursor, 50);
    if (page.error) return reportError(ctx, page.error);
    all.push(...page.data.items);
    cursor = page.data.nextCursor;
    if (cursor === undefined || (isIndex && all.length >= Number(target))) break;
  }
  if (isIndex) {
    const item = all[Number(target) - 1];
    if (item === undefined) {
      ctx.io.err(`error: there is no item #${target} in the inbox.`);
      return EXIT_FAILURE;
    }
    return { kind: "item", item };
  }
  const exact = all.find((item) => item.id === target);
  const matches = exact
    ? [exact]
    : target.length >= 6
      ? all.filter((i) => i.id.startsWith(target))
      : [];
  if (matches.length === 1) return { kind: "item", item: matches[0] as InboxItemView };
  if (matches.length > 1) {
    ctx.io.err(`error: "${target}" matches several items; use more characters.`);
    return EXIT_FAILURE;
  }
  // An item older than the pages searched can still be pinned or deleted by id.
  return { kind: "id", id: target };
}

async function copyCommand(
  args: ParsedArgs,
  ctx: CliContext,
  session: Session,
  target: string,
): Promise<number> {
  const found = await locate(ctx, session, target);
  if (typeof found === "number") return found;
  if (found.kind === "id") {
    ctx.io.err(`error: no item "${target}" among the ${String(MAX_PAGES * 50)} newest.`);
    return EXIT_FAILURE;
  }
  const { item } = found;
  if (!item.readable) {
    ctx.io.err(
      `error: that item is unreadable: ${describeUnreadable(item, session.credentials.keyVersion)}.`,
    );
    return EXIT_FAILURE;
  }
  const text = item.payload.text;
  if (hasFlag(args, "stdout")) {
    ctx.io.out(text);
    return EXIT_OK;
  }
  const written = await ctx.platform.clipboard.write(text);
  if (written.error !== null) {
    ctx.io.err(`error: ${written.error}. Use --stdout to print the text instead.`);
    return EXIT_FAILURE;
  }
  ctx.io.out(`Copied a ${item.kind} (${String(text.length)} characters) to the clipboard.`);
  return EXIT_OK;
}

async function itemActionCommand(
  ctx: CliContext,
  session: Session,
  action: "pin" | "rm",
  target: string,
): Promise<number> {
  const found = await locate(ctx, session, target);
  if (typeof found === "number") return found;
  const itemId = found.kind === "item" ? found.item.id : found.id;
  const deps = { inbox: session.plane };
  const input = { credentials: session.credentials, itemId };
  const result =
    action === "pin" ? await toggleInboxItemPin(deps, input) : await removeInboxItem(deps, input);
  if (result.error) return reportError(ctx, result.error);
  ctx.io.out(action === "pin" ? `Toggled the pin of ${itemId}.` : `Deleted ${itemId}.`);
  return EXIT_OK;
}
