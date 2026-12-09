/**
 * Deterministic secret detector for the Mesh Inbox send guard (ADR 0008).
 *
 * It reports which KINDS of secret appear, never the matched text, so a caller
 * cannot log a credential by accident. It runs locally before encryption.
 */

export const SECRET_KINDS = [
  "aws_access_key",
  "github_token",
  "anthropic_key",
  "openai_key",
  "stripe_key",
  "private_key",
  "jwt",
  "env_secret",
] as const;

export type SecretKind = (typeof SECRET_KINDS)[number];

export interface SecretScanResult {
  readonly hasSecret: boolean;
  /** Distinct kinds found, in {@link SECRET_KINDS} order. Never the values. */
  readonly matches: readonly SecretKind[];
}

const TOKEN_PATTERNS: ReadonlyArray<readonly [SecretKind, RegExp]> = [
  ["aws_access_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["github_token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ["github_token", /\bgithub_pat_[A-Za-z0-9_]{22,}\b/],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  // Legacy `sk-` + alphanumerics, or the `sk-proj-`/`sk-svcacct-`/`sk-admin-` families.
  ["openai_key", /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/],
  ["openai_key", /\bsk-[A-Za-z0-9]{32,}\b/],
  ["stripe_key", /\b[sr]k_live_[A-Za-z0-9]{16,}\b/],
  [
    "private_key",
    /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|PGP|ENCRYPTED) )?PRIVATE KEY(?: BLOCK)?-----/,
  ],
];

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{10,}/g;

const ENV_LINE =
  /^\s*(?:export\s+)?[A-Z0-9_]*?(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?|AUTH)[A-Z0-9_]*\s*=\s*(\S.*?)\s*$/gm;

const PLACEHOLDER =
  /^(?:<.*>|\$\{?\w+\}?|your[-_ ].*|change[-_ ]?me|x{3,}|\*{3,}|\.{3,}|todo|null|none|true|false|example.*|placeholder.*)$/i;

function base64urlJson(segment: string): unknown {
  try {
    const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4)));
  } catch {
    return undefined;
  }
}

function hasJwt(text: string): boolean {
  for (const match of text.matchAll(JWT_PATTERN)) {
    const header = base64urlJson(match[0].split(".")[0] ?? "");
    if (typeof header === "object" && header !== null && !Array.isArray(header)) return true;
  }
  return false;
}

function hasEnvSecret(text: string): boolean {
  for (const match of text.matchAll(ENV_LINE)) {
    const value = (match[1] ?? "").replace(/^(["'])(.*)\1$/, "$2").trim();
    if (value.length < 8) continue;
    if (/^\d+$/.test(value) || PLACEHOLDER.test(value)) continue;
    return true;
  }
  return false;
}

export function scanSecrets(text: string): SecretScanResult {
  const found = new Set<SecretKind>();
  for (const [kind, pattern] of TOKEN_PATTERNS) {
    if (pattern.test(text)) found.add(kind);
  }
  if (hasJwt(text)) found.add("jwt");
  if (hasEnvSecret(text)) found.add("env_secret");
  const matches = SECRET_KINDS.filter((kind) => found.has(kind));
  return { hasSecret: matches.length > 0, matches };
}
