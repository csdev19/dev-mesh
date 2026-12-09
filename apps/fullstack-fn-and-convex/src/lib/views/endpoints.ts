import type { DirectoryTransport } from "../control-plane/controlPlane";

/**
 * Client-side twin of the directory rules in `convex-api/lib/dataPlaneRules`.
 * Convex validates every row on write, but a row is still data another device
 * wrote: the browser checks it again before it connects to it or links to it.
 */

const MAX_URL_LENGTH = 512;
const URL_PATH = /^\/[A-Za-z0-9._~/-]*$/;
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Name spaces that only resolve on a private network, never a public relay or preview. */
const PRIVATE_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".intranet",
  ".corp",
  ".private",
  ".home",
  ".home.arpa",
];
const TS_NET_SUFFIX = ".ts.net";
// Whitespace, control characters (C0, DEL, C1), backslashes and percent escapes: `new URL`
// would silently strip or rewrite them, so the raw text is rejected first.
// eslint-disable-next-line no-control-regex
const UNSAFE_RAW = /[\s\\%\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

/**
 * A name that looks like a public DNS host: two or more valid labels, no trailing
 * dot, no private-network suffix and a non-numeric top label. The last rule also
 * rejects every IPv4 literal (`new URL` normalises `2130706433` and `0x7f.1` to
 * dotted decimal) and the bracketed IPv6 form never reaches here.
 */
function looksPublicHost(host: string): boolean {
  if (host === "localhost" || host.startsWith("[")) return false;
  if (PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => DNS_LABEL.test(label))) return false;
  return !/^\d+$/.test(labels[labels.length - 1]!);
}

export type EndpointScheme = "wss:" | "https:";

/**
 * Returns the URL when it is an acceptable data-plane pointer for `transport`,
 * `null` otherwise. `wss:` for PTY endpoints, `https:` for previews. No userinfo,
 * query or fragment; a Tailscale pointer is a `*.ts.net` host, a relay pointer a
 * public DNS name with a non-root plain path.
 */
export function validateDirectoryUrl(
  value: string,
  scheme: EndpointScheme,
  transport: DirectoryTransport,
): string | null {
  if (value.length === 0 || value.length > MAX_URL_LENGTH) return null;
  if (UNSAFE_RAW.test(value) || /\/\.{1,2}(\/|$)/.test(value)) return null;
  if (!value.toLowerCase().startsWith(`${scheme}//`)) return null;
  if (value.includes("?") || value.includes("#")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== scheme) return null;
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (transport === "tailscale_serve") {
    if (!host.endsWith(TS_NET_SUFFIX) || host.length === TS_NET_SUFFIX.length) return null;
    if (!looksPublicHost(host)) return null;
    return URL_PATH.test(url.pathname) ? value : null;
  }
  if (!looksPublicHost(host)) return null;
  return url.pathname === "/" || !URL_PATH.test(url.pathname) ? null : value;
}

export const validateSessionEndpoint = (value: string, transport: DirectoryTransport) =>
  validateDirectoryUrl(value, "wss:", transport);

/**
 * The URL a preview card may link to, or `null` when it must be shown without a
 * link. Only `https:`: a `javascript:`, `http:` or `data:` value from a hostile
 * row never becomes an `href`.
 */
export const safePreviewUrl = (value: string, transport: DirectoryTransport) =>
  validateDirectoryUrl(value, "https:", transport);
