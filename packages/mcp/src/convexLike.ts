import { ConvexHttpClient } from "convex/browser";
import type { FunctionReference } from "convex/server";
import { isAllowedConvexUrl } from "@dev-mesh/domain/schemas";

/**
 * The only surface of a Convex client the MCP server needs. `ConvexHttpClient`
 * and the `convex-test` backend both satisfy it.
 */
export interface ConvexLike {
  query(ref: FunctionReference<"query">, args: Record<string, unknown>): Promise<unknown>;
  mutation(ref: FunctionReference<"mutation">, args: Record<string, unknown>): Promise<unknown>;
}

export type ConvexConnector = (url: string) => ConvexLike;

/** Real client: stateless HTTP, enough for request/response tools. */
export const connectConvexHttp: ConvexConnector = (url) => {
  // Same policy as the CLI: https, or http only for a local development backend.
  if (!isAllowedConvexUrl(url)) {
    throw new Error(
      "Refusing to connect: the Convex URL in the credentials must be https (http only for localhost or 127.0.0.1).",
    );
  }
  const client = new ConvexHttpClient(url, { logger: false });
  return {
    query: (ref, args) => client.query(ref, args),
    mutation: (ref, args) => client.mutation(ref, args),
  };
};
