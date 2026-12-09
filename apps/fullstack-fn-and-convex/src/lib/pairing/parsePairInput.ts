import { parseInvite } from "@dev-mesh/application";
import { ConvexUrlSchema, normalizePairingCode } from "@dev-mesh/domain/schemas";

export interface PairInput {
  /** Normalized `XXXX-XXXX`. */
  readonly code: string;
  /** Validated, without a trailing slash. */
  readonly convexUrl: string;
  /** The URL came from the invite itself (BYOC), not from the default or the custom field. */
  readonly urlFromInvite: boolean;
}

export type PairInputResult =
  | { readonly data: PairInput; readonly error: null }
  | { readonly data: null; readonly error: string };

export interface PairInputOptions {
  /** The deployment this build points at (`VITE_CONVEX_URL`), if any. */
  readonly defaultConvexUrl?: string | null | undefined;
  /** What the person typed under "Custom Convex URL". Ignored when the invite carries one. */
  readonly customConvexUrl?: string | undefined;
}

const normalizeUrl = (url: string) => url.replace(/\/+$/, "");

/**
 * Turns whatever reaches the pairing screen into one validated `{ code, convexUrl }`:
 * a scanned or pasted `devmesh://join?c=..&u=..` invite, or a typed code with
 * the Convex URL taken from the custom field or the build default. The URL must
 * be `https` (`http` only for localhost); the same rule `submitJoin` enforces,
 * applied early so the screen can say why.
 */
export function parsePairInput(raw: string, options: PairInputOptions = {}): PairInputResult {
  const text = raw.trim();
  if (text === "") return { data: null, error: "Enter the pairing code or scan the QR." };

  const invite = parseInvite(text);
  if (invite.error !== null) return { data: null, error: invite.error.message };

  if (invite.data.convexUrl !== undefined) {
    return {
      data: {
        code: invite.data.code,
        convexUrl: normalizeUrl(invite.data.convexUrl),
        urlFromInvite: true,
      },
      error: null,
    };
  }

  const custom = options.customConvexUrl?.trim();
  const candidate = custom !== undefined && custom !== "" ? custom : options.defaultConvexUrl;
  if (candidate === undefined || candidate === null || candidate === "") {
    return {
      data: null,
      error: "This code has no Convex URL. Scan the QR, or enter the deployment URL below.",
    };
  }
  const url = ConvexUrlSchema.safeParse(candidate);
  if (!url.success) {
    return {
      data: null,
      error: `Invalid Convex URL "${candidate}": it must start with https:// (http is allowed only for localhost).`,
    };
  }
  return {
    data: { code: invite.data.code, convexUrl: normalizeUrl(url.data), urlFromInvite: false },
    error: null,
  };
}

/** `host[:port]` of a Convex URL, the part a person can check at a glance. */
export function backendHost(convexUrl: string): string {
  try {
    return new URL(convexUrl).host;
  } catch {
    return convexUrl;
  }
}

/**
 * An invite (QR or link) can point this browser at ANY backend, and the backend
 * is the one party that sees the pairing material. So an invite whose Convex URL
 * is not one this browser already trusts (the stored credentials' deployment, or
 * the one this build was made for) must be confirmed by a person who sees the
 * host first. A typed code with the build default or the custom field needs no
 * extra step: the person chose that URL themselves.
 */
export function needsBackendConfirmation(
  input: PairInput,
  knownUrls: readonly (string | null | undefined)[],
): boolean {
  if (!input.urlFromInvite) return false;
  const target = normalizeUrl(input.convexUrl).toLowerCase();
  return !knownUrls.some(
    (known) =>
      known !== undefined &&
      known !== null &&
      known !== "" &&
      normalizeUrl(known).toLowerCase() === target,
  );
}

/** Live input masking for the manual field: uppercase `XXXX-XXXX`, at most 8 characters. */
export function formatCodeInput(raw: string): string {
  // A pasted invite link is left alone; `parsePairInput` reads it whole.
  if (raw.includes("://")) return raw;
  const compact = raw
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, "")
    .slice(0, 8);
  return compact.length > 4 ? `${compact.slice(0, 4)}-${compact.slice(4)}` : compact;
}

/** True when `raw` already is a complete, valid code. */
export function isCompleteCode(raw: string): boolean {
  return normalizePairingCode(raw) !== null;
}
