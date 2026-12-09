import type { IInboxPort } from "@dev-mesh/domain/repositories";
import { createWebControlPlane, type ConvexLike } from "../control-plane/controlPlane";

export type { ConvexLike } from "../control-plane/controlPlane";

/** `IInboxPort` over a Convex client: the inbox slice of {@link createWebControlPlane}. */
export function createConvexInboxPort(convex: ConvexLike): IInboxPort {
  return createWebControlPlane(convex);
}
