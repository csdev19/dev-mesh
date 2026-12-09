import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { isAllowedConvexUrl } from "@dev-mesh/domain/schemas";
import {
  createWebControlPlane,
  type ConvexLike,
  type WebControlPlane,
  type WebControlPlaneOptions,
} from "./control-plane/controlPlane";

/**
 * Refuses a plain-http Convex URL that is not a local dev backend: every request
 * carries the device token hash, pairing material or encrypted inbox items. The
 * single choke point for every URL the browser connects to, whether it came from
 * the stored credentials, a QR invite or the custom-URL field.
 */
export function assertAllowedConvexUrl(url: string): string {
  if (!isAllowedConvexUrl(url)) {
    throw new Error(
      `Refusing to connect to "${url}": the Convex URL must be https (http only for localhost or 127.0.0.1).`,
    );
  }
  return url.replace(/\/+$/, "");
}

/** A control plane plus the means to stop talking to it. */
export interface ConvexRuntime {
  readonly url: string;
  readonly plane: WebControlPlane;
  /** Closes the websocket and drops every subscription. Idempotent. */
  close(): void;
}

/** The slice of `ConvexClient` the runtime uses, so tests can pass a fake. */
export interface LiveClient {
  query: ConvexLike["query"];
  mutation: ConvexLike["mutation"];
  onUpdate(
    ref: Parameters<ConvexLike["query"]>[0],
    args: Parameters<ConvexLike["query"]>[1],
    callback: (value: unknown) => void,
    onError?: (error: Error) => void,
  ): () => void;
  close(): Promise<void> | void;
}

/**
 * The live runtime: a websocket `ConvexClient` built from the Convex URL stored
 * with the credentials, so the default hosted deployment and a bring-your-own one
 * (BYOC) take the same path. Presence, telemetry and the inbox are subscriptions,
 * so the views update without polling.
 */
export function createConvexRuntime(
  url: string,
  options: WebControlPlaneOptions = {},
  connect: (address: string) => LiveClient = (address) =>
    new ConvexClient(address, { logger: false }) as unknown as LiveClient,
): ConvexRuntime {
  const address = assertAllowedConvexUrl(url);
  const client = connect(address);
  let closed = false;
  const plane = createWebControlPlane(
    {
      query: (ref, args) => client.query(ref, args),
      mutation: (ref, args) => client.mutation(ref, args),
      watch: (ref, args, onNext, onError) => client.onUpdate(ref, args, onNext, onError),
    },
    options,
  );
  return {
    url: address,
    plane,
    close() {
      if (closed) return;
      closed = true;
      void client.close();
    },
  };
}

/**
 * Stateless HTTP control plane for the unpaired steps (joining with a code,
 * one-shot sends from the share target): no websocket to keep open.
 */
export function createHttpControlPlane(
  url: string,
  options: WebControlPlaneOptions = {},
): WebControlPlane {
  const client = new ConvexHttpClient(assertAllowedConvexUrl(url), { logger: false });
  return createWebControlPlane(
    {
      query: (ref, args) => client.query(ref, args),
      mutation: (ref, args) => client.mutation(ref, args),
    },
    options,
  );
}
