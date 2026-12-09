import { ConvexHttpClient } from "convex/browser";
import type { FunctionReference } from "convex/server";
import { PairingInvitePayloadSchema } from "@dev-mesh/domain/schemas";

/** Environment variable that selects the control plane when `--convex` is absent. */
export const CONVEX_URL_ENV = "DEV_MESH_CONVEX_URL";

/**
 * Built-in control plane. There is no hosted Dev Mesh deployment yet, so there
 * is no default: until one is published, pass `--convex <url>` (bring your own
 * Convex) or set `DEV_MESH_CONVEX_URL`.
 */
export const DEFAULT_CONVEX_URL: string | null = null;

/**
 * The only surface of a Convex client the CLI needs. `ConvexHttpClient` and
 * the `convex-test` backend both satisfy it, so the adapter is transport-agnostic.
 */
export interface ConvexLike {
  query(ref: FunctionReference<"query">, args: Record<string, unknown>): Promise<unknown>;
  mutation(ref: FunctionReference<"mutation">, args: Record<string, unknown>): Promise<unknown>;
}

export type ConvexConnector = (url: string) => ConvexLike;

/** Real client. `ConvexHttpClient` is stateless HTTP: fine for one-shot commands and polling. */
export const connectConvexHttp: ConvexConnector = (url) => {
  const client = new ConvexHttpClient(url, { logger: false });
  return {
    query: (ref, args) => client.query(ref, args),
    mutation: (ref, args) => client.mutation(ref, args),
  };
};

export type ConvexUrlResult =
  | { readonly data: string; readonly error: null }
  | { readonly data: null; readonly error: string };

/**
 * Picks the control-plane URL: `--convex` flag, then `DEV_MESH_CONVEX_URL`,
 * then the stored credentials' URL, then {@link DEFAULT_CONVEX_URL}.
 * The result is validated (`http(s)` URL) and normalized without a trailing slash.
 */
export function resolveConvexUrl(options: {
  readonly flag?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stored?: string | undefined;
}): ConvexUrlResult {
  const candidate =
    options.flag ?? options.env?.[CONVEX_URL_ENV] ?? options.stored ?? DEFAULT_CONVEX_URL;
  if (candidate === null || candidate === undefined || candidate === "") {
    return {
      data: null,
      error: `No Convex URL. Pass --convex <url> or set ${CONVEX_URL_ENV}.`,
    };
  }
  const parsed = PairingInvitePayloadSchema.shape.convexUrl.safeParse(candidate);
  if (!parsed.success) {
    return { data: null, error: `Invalid Convex URL "${candidate}"; expected http(s)://...` };
  }
  return { data: parsed.data.replace(/\/+$/, ""), error: null };
}
