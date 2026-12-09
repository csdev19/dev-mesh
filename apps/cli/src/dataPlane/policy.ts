import { z } from "zod";

/** Largest value of `maxAttachedClients`. */
export const MAX_ATTACHED_CLIENTS_LIMIT = 16;
export const DEFAULT_BRIDGE_PORT = 47_821;
/** Path the PTY bridge is served on, on the node's MagicDNS name (Route 1). */
export const BRIDGE_SERVE_PATH = "/mesh-pty";

const SESSION_PATTERN = /^[A-Za-z0-9._:*?-]{1,64}$/;

function isSecureRelayUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === "https:" || url.protocol === "wss:") &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === ""
  );
}

/**
 * The `dataPlane` section of the sovereign `policy.json`. Everything fails
 * closed: the data plane is off, the PTY bridge attaches to no session, and
 * there is no relay. Convex can never change any of it.
 *
 * Strict: an unknown key (a typo such as `allowedSession`, or a setting from a
 * newer version) invalidates the whole section, which disables the data plane
 * and says why, instead of silently dropping a restriction the owner meant.
 */
export const DataPlanePolicySchema = z
  .object({
    /** Master switch: `dev-mesh up` starts the data plane only when this is true. */
    enabled: z.boolean().default(false),
    /** Without this the PTY bridge never starts and no session is advertised. */
    allowPty: z.boolean().default(false),
    /**
     * Glob patterns (`*` and `?`) of the tmux session names a browser may attach
     * to. Empty means none. Only matching sessions are advertised to Convex.
     */
    allowedSessions: z
      .array(z.string().regex(SESSION_PATTERN, "Not a valid session name pattern."))
      .max(64)
      .default([]),
    /** Browser clients attached at once, over every session and both routes. */
    maxAttachedClients: z.number().int().min(1).max(MAX_ATTACHED_CLIENTS_LIMIT).default(2),
    /**
     * Which route the daemon serves and advertises. `auto` picks Tailscale Serve
     * when this node has HTTPS certificates, else the relay when `relayUrl` is set.
     */
    transport: z.enum(["auto", "tailscale_serve", "e2ee_relay"]).default("auto"),
    /** Base URL of the E2EE relay (Route 2). https or wss only; no default. */
    relayUrl: z
      .string()
      .max(512)
      .refine(isSecureRelayUrl, "relayUrl must be an https:// or wss:// URL without credentials.")
      .optional(),
    /** Loopback port of the local PTY WebSocket server (Route 1). */
    bridgePort: z.number().int().min(1024).max(65_535).default(DEFAULT_BRIDGE_PORT),
  })
  .strict();
export type DataPlanePolicy = z.infer<typeof DataPlanePolicySchema>;

export const DEFAULT_DATA_PLANE_POLICY: DataPlanePolicy = DataPlanePolicySchema.parse({});

/** Glob match of a session name: `*` is any run of characters, `?` exactly one. Never a regex from input. */
export function globMatches(pattern: string, name: string): boolean {
  // Iterative matcher with single-star backtracking: no regex, no exponential blow-up.
  let p = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    const pc = pattern[p];
    if (pc === "*") {
      star = p;
      resume = n;
      p += 1;
    } else if (pc !== undefined && (pc === "?" || pc === name[n])) {
      p += 1;
      n += 1;
    } else if (star >= 0) {
      p = star + 1;
      resume += 1;
      n = resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p += 1;
  return p === pattern.length;
}

/** True when this host's policy lets a browser attach to `sessionName`. */
export function isSessionAllowed(policy: DataPlanePolicy, sessionName: string): boolean {
  return (
    policy.enabled &&
    policy.allowPty &&
    policy.allowedSessions.some((pattern) => globMatches(pattern, sessionName))
  );
}
