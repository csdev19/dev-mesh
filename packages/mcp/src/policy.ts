import { readFileSync, existsSync, statSync } from "node:fs";
import { z } from "zod";
import { policyPath } from "./credentials";

/**
 * `~/.dev-mesh/mcp-policy.json`: what the HUMAN lets agents do through this
 * server. It is never written by the server and never sent anywhere.
 *
 * Strict on purpose: an unknown key (a typo such as `allowedSlug`) makes the
 * whole file invalid, which disables running, instead of silently widening it.
 */
export const McpPolicySchema = z
  .object({
    /** REQUIRED for `mesh_run_action`: only these slugs may run. Omitted or `[]`: none. */
    allowedSlugs: z.array(z.string().min(1).max(64)).max(256).optional(),
    /** REQUIRED for `mesh_run_action`: only these devices (id or name). Omitted or `[]`: none. */
    allowedDevices: z.array(z.string().min(1).max(128)).max(256).optional(),
    /** `true` enables `mesh_inbox_send` (still two-step confirmed). Default `false`. */
    allowInboxSend: z.boolean().default(false),
    /** `true` enables `mesh_run_action` (also needs `allowedSlugs` and `allowedDevices`). Default `false`. */
    allowRunAction: z.boolean().default(false),
    /** `true` disables `mesh_inbox_send` and `mesh_run_action`, overriding both allow flags. Default `false`. */
    readOnly: z.boolean().default(false),
    /** `true` lets `mesh_inbox_list` return the text of items that look like secrets. Default `false`. */
    revealInboxSecrets: z.boolean().default(false),
  })
  .strict();
export type McpPolicy = z.infer<typeof McpPolicySchema>;

export type PolicyState =
  /** No file: the server runs read-only (`mesh_inbox_send` and `mesh_run_action` disabled). */
  | { readonly status: "absent" }
  /** The file exists but is unusable. Fails closed exactly like `absent`. */
  | { readonly status: "invalid"; readonly message: string }
  | { readonly status: "loaded"; readonly policy: McpPolicy };

/** Loads the policy; reads the file on every call so an edit applies without a restart. */
export function loadPolicy(home: string): PolicyState {
  const path = policyPath(home);
  try {
    if (!existsSync(path)) return { status: "absent" };
    // The policy gates remote execution: refuse one another user could have edited.
    const mode = statSync(path).mode;
    if (process.platform !== "win32" && (mode & 0o022) !== 0) {
      return {
        status: "invalid",
        message: `${path} is writable by other users; refusing to use it. Run: chmod 600 ${path}`,
      };
    }
    const json: unknown = JSON.parse(readFileSync(path, "utf8"));
    const parsed = McpPolicySchema.safeParse(json);
    return parsed.success
      ? { status: "loaded", policy: parsed.data }
      : { status: "invalid", message: `${path} does not match the policy format.` };
  } catch {
    return { status: "invalid", message: `${path} could not be read as JSON.` };
  }
}

const POLICY_HINT = "Do not try to create it yourself.";

function writeDisabledReason(state: PolicyState, what: string, flag: string): string | null {
  switch (state.status) {
    case "absent":
      return `${what} is disabled until the user creates ~/.dev-mesh/mcp-policy.json with ${flag} (see the dev-mesh-mcp README). ${POLICY_HINT}`;
    case "invalid":
      return `${what} is disabled: ${state.message}`;
    case "loaded":
      if (state.policy.readOnly) return "The user's MCP policy is read-only.";
      return state.policy[flag === "allowInboxSend" ? "allowInboxSend" : "allowRunAction"]
        ? null
        : `${what} is disabled: the user's MCP policy does not set ${flag}: true.`;
  }
}

/** Why `mesh_inbox_send` may not proceed under this policy, or `null` when it may. */
export function sendDisabledReason(state: PolicyState): string | null {
  return writeDisabledReason(state, "Sending to the inbox", "allowInboxSend");
}

/** Why `mesh_run_action` may not proceed under this policy, or `null` when it may. */
export function runDisabledReason(state: PolicyState): string | null {
  return writeDisabledReason(state, "Running actions", "allowRunAction");
}
