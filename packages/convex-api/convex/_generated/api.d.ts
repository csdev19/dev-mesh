/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as actionRuns from "../actionRuns.js";
import type * as actions from "../actions.js";
import type * as devices from "../devices.js";
import type * as inboxItems from "../inboxItems.js";
import type * as lib_actionRules from "../lib/actionRules.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_dataPlaneRules from "../lib/dataPlaneRules.js";
import type * as lib_errors from "../lib/errors.js";
import type * as lib_inboxRules from "../lib/inboxRules.js";
import type * as lib_pairingRules from "../lib/pairingRules.js";
import type * as lib_rateLimits from "../lib/rateLimits.js";
import type * as lib_telemetryRules from "../lib/telemetryRules.js";
import type * as lib_validation from "../lib/validation.js";
import type * as lib_views from "../lib/views.js";
import type * as pairingSessions from "../pairingSessions.js";
import type * as presence from "../presence.js";
import type * as previews from "../previews.js";
import type * as sessions from "../sessions.js";
import type * as workspaces from "../workspaces.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  actionRuns: typeof actionRuns;
  actions: typeof actions;
  devices: typeof devices;
  inboxItems: typeof inboxItems;
  "lib/actionRules": typeof lib_actionRules;
  "lib/auth": typeof lib_auth;
  "lib/dataPlaneRules": typeof lib_dataPlaneRules;
  "lib/errors": typeof lib_errors;
  "lib/inboxRules": typeof lib_inboxRules;
  "lib/pairingRules": typeof lib_pairingRules;
  "lib/rateLimits": typeof lib_rateLimits;
  "lib/telemetryRules": typeof lib_telemetryRules;
  "lib/validation": typeof lib_validation;
  "lib/views": typeof lib_views;
  pairingSessions: typeof pairingSessions;
  presence: typeof presence;
  previews: typeof previews;
  sessions: typeof sessions;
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
  presence: import("@convex-dev/presence/_generated/component.js").ComponentApi<"presence">;
};
