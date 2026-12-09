/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as categories from "../categories.js";
import type * as devices from "../devices.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_errors from "../lib/errors.js";
import type * as lib_pairingRules from "../lib/pairingRules.js";
import type * as lib_rateLimits from "../lib/rateLimits.js";
import type * as lib_validation from "../lib/validation.js";
import type * as lib_views from "../lib/views.js";
import type * as pairingSessions from "../pairingSessions.js";
import type * as todos from "../todos.js";
import type * as workspaces from "../workspaces.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  categories: typeof categories;
  devices: typeof devices;
  "lib/auth": typeof lib_auth;
  "lib/errors": typeof lib_errors;
  "lib/pairingRules": typeof lib_pairingRules;
  "lib/rateLimits": typeof lib_rateLimits;
  "lib/validation": typeof lib_validation;
  "lib/views": typeof lib_views;
  pairingSessions: typeof pairingSessions;
  todos: typeof todos;
  workspaces: typeof workspaces;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
};
