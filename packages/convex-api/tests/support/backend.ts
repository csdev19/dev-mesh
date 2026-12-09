/// <reference types="vite/client" />
import presenceTest from "@convex-dev/presence/test";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import { convexTest } from "convex-test";
import schema from "../../convex/schema";

const modules = import.meta.glob("../../convex/**/*.ts");

/** A fresh in-memory Convex backend with the rate-limiter and presence components registered. */
export function newBackend() {
  const t = convexTest(schema, modules);
  rateLimiterTest.register(t, "rateLimiter");
  presenceTest.register(t, "presence");
  return t;
}
export type Backend = ReturnType<typeof newBackend>;
