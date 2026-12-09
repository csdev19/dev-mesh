import type { CommandRunner } from "../platform/process";
import { sanitizeInline } from "../sanitize";

/**
 * Wrapper around the `tailscale` CLI for Route 1.
 *
 * Only two subcommands are ever run: `tailscale status --json` (read-only) and
 * `tailscale serve ...`, which binds a loopback port onto an HTTPS mount of this
 * node's MagicDNS name, reachable by the tailnet only. Public-internet exposure
 * is deliberately not implemented: {@link TailscaleServe} refuses to run
 * anything else, and a test scans the sources for the forbidden subcommand.
 *
 * Every call passes an explicit argument array (no shell). The port and the
 * path are validated before they reach an argument.
 */

/** HTTPS ports `tailscale serve` accepts. A preview takes one so it can sit at the URL root. */
export const SERVE_HTTPS_PORTS: readonly number[] = [443, 8443, 10_000];

export interface ServeMount {
  /** One of {@link SERVE_HTTPS_PORTS}. */
  readonly httpsPort: number;
  /** `/` or a plain path such as `/mesh-pty`. */
  readonly path: string;
}

export type LocalHost = "127.0.0.1" | "::1";

export type TailscaleProbe =
  | { readonly ok: true; readonly dnsName: string }
  | { readonly ok: false; readonly reason: TailscaleProblem; readonly message: string };

export type TailscaleProblem =
  | "NOT_INSTALLED"
  | "NOT_RUNNING"
  | "NO_DNS_NAME"
  | "HTTPS_DISABLED"
  | "UNREADABLE";

export type ServeResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

const PATH_PATTERN = /^\/[A-Za-z0-9._~/-]*$/;
const DNS_NAME_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/;

export function validateMountPath(path: string): string | null {
  if (!PATH_PATTERN.test(path) || /(^|\/)\.\.?(\/|$)/.test(path) || path.includes("//")) {
    return "The path must start with / and use only letters, digits and . _ ~ - /";
  }
  return null;
}

function validateMount(mount: ServeMount): string | null {
  if (!SERVE_HTTPS_PORTS.includes(mount.httpsPort)) {
    return `tailscale serve accepts HTTPS ports ${SERVE_HTTPS_PORTS.join(", ")} only.`;
  }
  return validateMountPath(mount.path);
}

/** `https://<host>.<tailnet>.ts.net[:port]<path>`; a non-root path gets a trailing slash. */
export function mountUrl(dnsName: string, mount: ServeMount): string {
  const port = mount.httpsPort === 443 ? "" : `:${String(mount.httpsPort)}`;
  const path = mount.path === "/" || mount.path.endsWith("/") ? mount.path : `${mount.path}/`;
  return `https://${dnsName}${port}${path}`;
}

/** `wss://<host>.<tailnet>.ts.net[:port]<path>` of a mount, without a trailing slash. */
export function mountWssUrl(dnsName: string, mount: ServeMount): string {
  const port = mount.httpsPort === 443 ? "" : `:${String(mount.httpsPort)}`;
  return `wss://${dnsName}${port}${mount.path}`;
}

interface StatusJson {
  readonly BackendState?: unknown;
  readonly CertDomains?: unknown;
  readonly Self?: { readonly DNSName?: unknown } | null;
}

/**
 * Reads `tailscale status --json` and says whether this node can serve HTTPS:
 * it must be running, have a MagicDNS name, and that name must be in
 * `CertDomains` (the tailnet enabled HTTPS certificates).
 */
export function interpretStatus(json: unknown): TailscaleProbe {
  const status = (typeof json === "object" && json !== null ? json : {}) as StatusJson;
  if (status.BackendState !== "Running") {
    return {
      ok: false,
      reason: "NOT_RUNNING",
      message: "Tailscale is not running or not logged in. Start it with `tailscale up`.",
    };
  }
  const raw = status.Self?.DNSName;
  const dnsName = typeof raw === "string" ? raw.replace(/\.$/, "").toLowerCase() : "";
  if (!DNS_NAME_PATTERN.test(dnsName)) {
    return {
      ok: false,
      reason: "NO_DNS_NAME",
      message: "This node has no MagicDNS name. Enable MagicDNS in the Tailscale admin console.",
    };
  }
  const domains = Array.isArray(status.CertDomains) ? status.CertDomains : [];
  if (!domains.some((d) => typeof d === "string" && d.toLowerCase() === dnsName)) {
    return {
      ok: false,
      reason: "HTTPS_DISABLED",
      message:
        "HTTPS certificates are not enabled for this tailnet, so no https:// URL can be served. Enable HTTPS in the Tailscale admin console (DNS > HTTPS Certificates).",
    };
  }
  return { ok: true, dnsName };
}

export interface TailscaleServeOptions {
  readonly run: CommandRunner;
  /** Defaults to `tailscale` on PATH. */
  readonly binary?: string;
}

/** The only subcommands this wrapper will execute. */
const ALLOWED_SUBCOMMANDS: ReadonlySet<string> = new Set(["status", "serve"]);

export class TailscaleServe {
  private readonly run: CommandRunner;
  private readonly binary: string;

  constructor(options: TailscaleServeOptions) {
    this.run = options.run;
    this.binary = options.binary ?? "tailscale";
  }

  /** Verifies the HTTPS certificate is available BEFORE anything is served or registered. */
  async probe(): Promise<TailscaleProbe> {
    const result = await this.exec(["status", "--json"], 10_000);
    if (!result.ok) {
      return "missing" in result && result.missing
        ? {
            ok: false,
            reason: "NOT_INSTALLED",
            message: "The tailscale CLI was not found. Install Tailscale or use the relay route.",
          }
        : {
            ok: false,
            reason: "NOT_RUNNING",
            message: "`tailscale status` failed. Is the Tailscale daemon running?",
          };
    }
    let json: unknown;
    try {
      json = JSON.parse(result.stdout);
    } catch {
      return {
        ok: false,
        reason: "UNREADABLE",
        message: "`tailscale status --json` returned something unreadable.",
      };
    }
    return interpretStatus(json);
  }

  /**
   * Reads `tailscale serve status --json` and says what handler, if any,
   * already sits on `mount`. `unknown` means the status could not be read.
   */
  async occupant(mount: ServeMount): Promise<MountOccupant> {
    const result = await this.exec(["serve", "status", "--json"], 10_000);
    if (!result.ok) return { kind: "unknown" };
    return interpretServeStatus(result.stdout, mount);
  }

  /**
   * `tailscale serve --bg --https=<port> [--set-path=<path>] http://<host>:<port>`: tailnet only.
   *
   * It never silently replaces a handler somebody else put on the same HTTPS
   * port and path: the current status is read first, and the call is refused
   * unless the mount is free or its handler proxies to the target itself or to
   * one of `options.ownedTargets` (the proxy URLs Dev Mesh recorded for it).
   */
  async serve(
    mount: ServeMount,
    target: { readonly host: LocalHost; readonly port: number },
    options: { readonly ownedTargets?: readonly string[] } = {},
  ): Promise<ServeResult> {
    const invalid = validateMount(mount);
    if (invalid !== null) return { ok: false, message: invalid };
    if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65_535) {
      return { ok: false, message: "The local port must be between 1 and 65535." };
    }
    const host = target.host === "::1" ? "[::1]" : "127.0.0.1";
    const occupant = await this.occupant(mount);
    const where = `https port ${String(mount.httpsPort)} path ${mount.path}`;
    if (occupant.kind === "unknown") {
      return {
        ok: false,
        message: `could not read \`tailscale serve status --json\`, so it is not safe to mount ${where} (it might replace a handler that is not Dev Mesh's).`,
      };
    }
    if (occupant.kind === "handler") {
      const mine = [proxyUrl(host, target.port), ...(options.ownedTargets ?? [])].map(
        normalizeProxy,
      );
      if (occupant.proxy === null || !mine.includes(normalizeProxy(occupant.proxy))) {
        return {
          ok: false,
          message: `${where} is already served by something Dev Mesh did not start (${occupant.proxy === null ? "not a proxy handler" : sanitizeInline(occupant.proxy)}). Run \`tailscale serve status\`, remove it yourself or pick another path or port.`,
        };
      }
    }
    const args = [
      "serve",
      "--yes",
      "--bg",
      `--https=${String(mount.httpsPort)}`,
      ...(mount.path === "/" ? [] : [`--set-path=${mount.path}`]),
      proxyUrl(host, target.port),
    ];
    const result = await this.exec(args, 20_000);
    return result.ok
      ? { ok: true }
      : { ok: false, message: `tailscale serve failed (${failureText(result)}).` };
  }

  /** Removes one mount. A mount that is already gone counts as success (teardown is idempotent). */
  async unserve(mount: ServeMount): Promise<ServeResult> {
    const invalid = validateMount(mount);
    if (invalid !== null) return { ok: false, message: invalid };
    const args = [
      "serve",
      "--yes",
      `--https=${String(mount.httpsPort)}`,
      ...(mount.path === "/" ? [] : [`--set-path=${mount.path}`]),
      "off",
    ];
    const result = await this.exec(args, 20_000);
    if (result.ok) return { ok: true };
    const stderr = "stderr" in result && typeof result.stderr === "string" ? result.stderr : "";
    if (/handler does not exist|no serve config|nothing to (remove|clear)/i.test(stderr)) {
      return { ok: true };
    }
    return { ok: false, message: `tailscale serve off failed (${failureText(result)}).` };
  }

  private exec(args: readonly string[], timeoutMs: number) {
    const subcommand = args[0] ?? "";
    // Fail closed: nothing but `status` and `serve` is ever run, whatever calls this.
    if (!ALLOWED_SUBCOMMANDS.has(subcommand) || args.some((a) => /funnel/i.test(a))) {
      throw new Error(`Refusing to run "tailscale ${subcommand}".`);
    }
    return this.run(this.binary, args, { timeoutMs, captureStderr: true });
  }
}

export type MountOccupant =
  | { readonly kind: "free" }
  /** `proxy` is `null` for handlers that are not a reverse proxy (static path, text). */
  | { readonly kind: "handler"; readonly proxy: string | null }
  | { readonly kind: "unknown" };

function proxyUrl(host: string, port: number): string {
  return `http://${host}:${String(port)}`;
}

function normalizeProxy(url: string): string {
  return url.trim().toLowerCase().replace(/\/+$/, "");
}

/**
 * Finds the handler of `mount` in the JSON of `tailscale serve status --json`:
 * `Web` is keyed `<dns name>:<https port>`, each with `Handlers` keyed by path.
 * An empty answer (no serve config) means the mount is free; anything that is
 * not the expected shape is `unknown`, never "free".
 */
export function interpretServeStatus(stdout: string, mount: ServeMount): MountOccupant {
  const text = stdout.trim();
  if (text === "") return { kind: "free" };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { kind: "unknown" };
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return { kind: "unknown" };
  const web = (json as { Web?: unknown }).Web;
  if (web === undefined || web === null) return { kind: "free" };
  if (typeof web !== "object") return { kind: "unknown" };
  for (const [key, site] of Object.entries(web)) {
    const colon = key.lastIndexOf(":");
    if (colon < 0 || Number(key.slice(colon + 1)) !== mount.httpsPort) continue;
    const handlers = (site as { Handlers?: unknown } | null)?.Handlers;
    if (handlers === undefined || handlers === null) continue;
    if (typeof handlers !== "object") return { kind: "unknown" };
    const handler = (handlers as Record<string, unknown>)[mount.path];
    if (handler === undefined) continue;
    const proxy = (handler as { Proxy?: unknown } | null)?.Proxy;
    return { kind: "handler", proxy: typeof proxy === "string" ? proxy : null };
  }
  return { kind: "free" };
}

function failureText(result: { readonly missing: boolean; readonly code: number }): string {
  return result.missing ? "the tailscale CLI is not installed" : `exit code ${String(result.code)}`;
}
