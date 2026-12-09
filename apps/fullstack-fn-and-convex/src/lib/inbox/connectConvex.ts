import { ConvexHttpClient } from "convex/browser";
import { isAllowedConvexUrl } from "@dev-mesh/domain/schemas";
import type { ConvexLike } from "./convexInboxPort";

/**
 * Stateless HTTP client for one-shot sends from the share target. Refuses a
 * plain-http URL that is not a local dev backend: the request carries the
 * device token hash and encrypted inbox items.
 */
export function connectConvexHttp(url: string): ConvexLike {
  if (!isAllowedConvexUrl(url)) {
    throw new Error(`Refusing to connect to "${url}": the Convex URL must be https.`);
  }
  const client = new ConvexHttpClient(url, { logger: false });
  return {
    query: (ref, args) => client.query(ref, args),
    mutation: (ref, args) => client.mutation(ref, args),
  };
}
