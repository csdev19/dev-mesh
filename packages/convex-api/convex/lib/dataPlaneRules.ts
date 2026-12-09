import { hasUnsafeTextChars } from "@dev-mesh/domain/schemas";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireDevice, type AuthedDevice } from "./auth";
import { MeshFailure } from "./errors";
import { rateLimiter } from "./rateLimits";

/**
 * Pure rules of the data-plane directory (`sessions` and `previews`, ADR 0006).
 * Convex only stores METADATA POINTERS here: where a tmux session or a local
 * web preview can be reached, never a PTY byte or an HTTP body. Hosts publish
 * their own rows; the browser still has to authenticate to the data plane
 * (attach ticket, relay handshake) before it reaches anything.
 */

export type DirectoryTransport = "tailscale_serve" | "e2ee_relay";

/** Per-device caps so a compromised runner token cannot grow a table without limit. */
export const MAX_SESSIONS_PER_DEVICE = 64;
export const MAX_PREVIEWS_PER_DEVICE = 32;
/** Page size of the workspace listings (256 devices x caps would be larger; this is the hard cap). */
export const MAX_DIRECTORY_LISTED = 500;
/** A row not refreshed for this long is hidden unless the caller asks for `includeStale`. */
export const DIRECTORY_STALE_AFTER_MS = 2 * 60_000;
/** An unchanged row is not rewritten more often than this (avoids reactive churn). */
export const DIRECTORY_REFRESH_THROTTLE_MS = 30_000;

export const MAX_TMUX_NAME_LENGTH = 64;
export const MAX_URL_LENGTH = 512;
export const MAX_LABEL_LENGTH = 64;
export const MAX_PROJECT_TAG_LENGTH = 64;
export const MAX_WINDOWS = 1000;
export const MAX_ATTACHED_CLIENTS = 1000;

const TMUX_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
/** Characters of a URL path: no query, fragment, escapes or backslashes. */
const URL_PATH = /^\/[A-Za-z0-9._~/-]*$/;
const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;
const TS_NET_SUFFIX = ".ts.net";

function bad(message: string): MeshFailure {
  return new MeshFailure("INVALID_ARGUMENT", message);
}

export function requireTmuxName(value: string): void {
  if (!TMUX_NAME.test(value)) {
    throw bad(`tmuxName must be 1-${MAX_TMUX_NAME_LENGTH} characters of [A-Za-z0-9._:-].`);
  }
}

function requireCount(value: number, field: string, min: number, max: number): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw bad(`${field} must be an integer between ${min} and ${max}.`);
  }
}

export function requireWindows(value: number): void {
  requireCount(value, "windows", 1, MAX_WINDOWS);
}

export function requireAttachedClients(value: number): void {
  requireCount(value, "attachedClients", 0, MAX_ATTACHED_CLIENTS);
}

export function requireLocalPort(value: number): void {
  requireCount(value, "localPort", 1, 65_535);
}

/** Untrusted display text: stored verbatim, but bounded and free of control and bidi characters. */
export function requireSafeText(value: string, field: string, maxLength: number): void {
  if (value.length === 0 || value.length > maxLength) {
    throw bad(`${field} must be 1-${maxLength} characters.`);
  }
  if (hasUnsafeTextChars(value)) {
    throw bad(`${field} must not contain control, line-break or bidirectional characters.`);
  }
}

/**
 * Validates a data-plane pointer and returns it unchanged.
 *
 * - `scheme` is `wss:` for PTY endpoints and `https:` for previews.
 * - No userinfo, query string or fragment: a pointer must never carry a
 *   credential (attach tickets and relay secrets travel out of band).
 * - `tailscale_serve`: the host must be a MagicDNS name (`*.ts.net`).
 * - `e2ee_relay`: the relay BASE URL on a public DNS name (no IP literal,
 *   `localhost` or single-label host). The path may be the root. A `/rooms/`
 *   path is refused: room ids are derived from the workspace key on the host
 *   and in the browser, so they must never be published to Convex, where any
 *   device (guests included) could read them and squat the browser seat.
 */
export function requireEndpointUrl(
  value: string,
  field: string,
  scheme: "wss:" | "https:",
  transport: DirectoryTransport,
): void {
  if (value.length === 0 || value.length > MAX_URL_LENGTH) {
    throw bad(`${field} must be 1-${MAX_URL_LENGTH} characters.`);
  }
  // `new URL` silently strips tabs and newlines and rewrites backslashes, so
  // the raw text is checked first.
  if (/[\s\\%]/.test(value) || hasUnsafeTextChars(value)) {
    throw bad(`${field} must not contain whitespace, backslashes, escapes or control characters.`);
  }
  if (/\/\.{1,2}(\/|$)/.test(value)) throw bad(`${field} must not contain dot segments.`);
  if (!value.toLowerCase().startsWith(`${scheme}//`)) {
    throw bad(`${field} must be a ${scheme === "wss:" ? "wss://" : "https://"} URL.`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw bad(`${field} is not a valid URL.`);
  }
  if (url.protocol !== scheme) {
    throw bad(`${field} must be a ${scheme === "wss:" ? "wss://" : "https://"} URL.`);
  }
  if (url.username !== "" || url.password !== "") {
    throw bad(`${field} must not embed credentials.`);
  }
  if (url.search !== "" || url.hash !== "" || value.includes("?") || value.includes("#")) {
    throw bad(`${field} must not carry a query string or fragment.`);
  }
  const host = url.hostname.toLowerCase();
  if (transport === "tailscale_serve") {
    if (!host.endsWith(TS_NET_SUFFIX) || host.length === TS_NET_SUFFIX.length) {
      throw bad(`${field} must point at a Tailscale MagicDNS host (*.ts.net).`);
    }
    if (host.startsWith(".") || host.includes("..")) {
      throw bad(`${field} has an invalid host.`);
    }
    if (!URL_PATH.test(url.pathname)) throw bad(`${field} has an invalid path.`);
    return;
  }
  if (
    !host.includes(".") ||
    host.startsWith("[") ||
    IPV4_LITERAL.test(host) ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local")
  ) {
    throw bad(`${field} must point at a public relay host name.`);
  }
  if (!URL_PATH.test(url.pathname)) throw bad(`${field} has an invalid path.`);
  if (/\/rooms(\/|$)/i.test(url.pathname)) {
    throw bad(`${field} must be the relay base URL; a room path must not be published.`);
  }
  // Sessions publish the bare relay URL; other pointers (previews) still need a path.
  if (scheme === "https:" && url.pathname === "/") {
    throw bad(`${field} must have a plain path.`);
  }
}

export interface SessionInput {
  tmuxName: string;
  windows: number;
  attachedClients: number;
  transport: DirectoryTransport;
  endpointUrl: string;
}

export function validateSession(input: SessionInput): void {
  requireTmuxName(input.tmuxName);
  requireWindows(input.windows);
  requireAttachedClients(input.attachedClients);
  requireEndpointUrl(input.endpointUrl, "endpointUrl", "wss:", input.transport);
}

export interface PreviewInput {
  localPort: number;
  label: string;
  projectTag?: string | undefined;
  transport: DirectoryTransport;
  httpsUrl: string;
  active?: boolean | undefined;
}

export function validatePreview(input: PreviewInput): void {
  requireLocalPort(input.localPort);
  requireSafeText(input.label, "label", MAX_LABEL_LENGTH);
  if (input.projectTag !== undefined) {
    requireSafeText(input.projectTag, "projectTag", MAX_PROJECT_TAG_LENGTH);
  }
  requireEndpointUrl(input.httpsUrl, "httpsUrl", "https:", input.transport);
}

/** Rejects a snapshot above the per-device cap or with a repeated natural key. */
export function requireSnapshotShape(
  keys: readonly (string | number)[],
  max: number,
  what: string,
): void {
  if (keys.length > max) {
    throw bad(`At most ${max} ${what} may be published per device.`);
  }
  if (new Set(keys).size !== keys.length) {
    throw bad(`Duplicate ${what} entries in the snapshot.`);
  }
}

export function staleCutoff(now: number): number {
  return now - DIRECTORY_STALE_AFTER_MS;
}

/** True when a still-fresh row need not be rewritten. */
export function isRefreshThrottled(updatedAt: number, now: number): boolean {
  return now - updatedAt < DIRECTORY_REFRESH_THROTTLE_MS;
}

/**
 * Removes every directory row of `deviceId`. Called when the device is
 * revoked, so its pointers disappear at once; the list queries ALSO filter on
 * `revokedAt` (as presence does), covering any revocation path that does not
 * go through `devices.revoke`.
 */
export async function deleteDeviceDirectory(
  ctx: MutationCtx,
  workspaceId: Id<"workspaces">,
  deviceId: Id<"devices">,
): Promise<void> {
  const sessions = await ctx.db
    .query("sessions")
    .withIndex("by_workspace_device", (q) =>
      q.eq("workspaceId", workspaceId).eq("deviceId", deviceId),
    )
    .take(MAX_SESSIONS_PER_DEVICE + 1);
  for (const row of sessions) await ctx.db.delete(row._id);
  const previews = await ctx.db
    .query("previews")
    .withIndex("by_workspace_device", (q) =>
      q.eq("workspaceId", workspaceId).eq("deviceId", deviceId),
    )
    .take(MAX_PREVIEWS_PER_DEVICE + 1);
  for (const row of previews) await ctx.db.delete(row._id);
}

/** Ids of the non-revoked devices of a workspace (listing filter). */
export async function activeDeviceIds(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
): Promise<Set<string>> {
  const devices: Doc<"devices">[] = await ctx.db
    .query("devices")
    .withIndex("by_workspace", (q) => q.eq("workspaceId", workspaceId))
    .take(256);
  return new Set(devices.filter((d) => d.revokedAt === undefined).map((d) => d._id as string));
}

/** Resolves an optional `deviceId` filter; missing and foreign ids answer identically. */
export async function resolveDeviceFilter(
  ctx: QueryCtx,
  workspaceId: Id<"workspaces">,
  deviceId: string | undefined,
): Promise<Id<"devices"> | undefined> {
  if (deviceId === undefined) return undefined;
  const id = ctx.db.normalizeId("devices", deviceId);
  const device = id === null ? null : await ctx.db.get(id);
  if (device === null || device.workspaceId !== workspaceId) {
    throw bad("Unknown device.");
  }
  return device._id;
}

/**
 * Authenticates a host that publishes its OWN directory rows. Guests install no
 * daemon, so they cannot publish (`UNAUTHORIZED`). There is deliberately no
 * `deviceId` argument anywhere on the write paths: rows always belong to the
 * caller. Consumes the per-device upsert budget before any validation.
 */
export async function requireHostDevice(
  ctx: MutationCtx,
  workspaceId: string,
  tokenHash: string,
): Promise<AuthedDevice> {
  const authed = await requireDevice(ctx, workspaceId, tokenHash);
  if (authed.device.role === "guest") throw new MeshFailure("UNAUTHORIZED");
  // `throws: false`: a throw would roll the consumption back.
  const limit = await rateLimiter.limit(ctx, "directoryUpsert", {
    key: authed.device._id,
    throws: false,
  });
  if (!limit.ok) {
    throw new MeshFailure(
      "RATE_LIMITED",
      `Too many directory updates; retry in ${Math.ceil(limit.retryAfter / 1000)}s.`,
    );
  }
  return authed;
}
