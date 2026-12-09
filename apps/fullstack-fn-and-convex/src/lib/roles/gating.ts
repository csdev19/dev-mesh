import { createMeshError } from "@dev-mesh/domain/errors";
import type { DeviceRole } from "@dev-mesh/domain/schemas";

/**
 * What a role may do in the web app. The control plane enforces the same rules
 * (`docs/adr/0009`, plan section 3); this module decides what the UI renders and
 * makes the service layer refuse before a request is built, so a hidden control
 * is also not callable.
 */
export type Capability =
  | "viewNodes"
  | "sendInbox"
  | "copyInbox"
  | "approvePairing"
  | "revokeDevice"
  | "rotateKey"
  | "syncKey"
  | "viewActions"
  | "editActions"
  | "triggerRun"
  | "readRunOutput"
  | "viewSessions"
  | "viewPreviews"
  | "openTerminal";

const GUEST: readonly Capability[] = [
  "viewNodes",
  "sendInbox",
  "copyInbox",
  "syncKey",
  // The catalog and run statuses hold no secrets; the output tail may, so it is owner-only.
  "viewActions",
  // The directories hold pointers (names, ports, URLs), never terminal data or secrets.
  "viewSessions",
  "viewPreviews",
];

const MATRIX: Readonly<Record<DeviceRole, readonly Capability[]>> = {
  owner: [
    ...GUEST,
    "approvePairing",
    "revokeDevice",
    "rotateKey",
    "editActions",
    "triggerRun",
    "readRunOutput",
    // A terminal is remote code execution on a host: only an owner signs the attach ticket.
    "openTerminal",
  ],
  // A runner executes work; it does not administer the workspace or trigger runs.
  runner: GUEST,
  guest: GUEST,
};

export function can(role: DeviceRole, capability: Capability): boolean {
  return MATRIX[role].includes(capability);
}

/**
 * Pin and delete belong to the owner and to the device that sent the item
 * (`inboxItems.togglePin` / `remove`), so a guest can tidy up its own items only.
 */
export function canManageInboxItem(
  role: DeviceRole,
  selfDeviceId: string,
  sourceDeviceId: string | undefined,
): boolean {
  return role === "owner" || (sourceDeviceId !== undefined && sourceDeviceId === selfDeviceId);
}

export type GateResult =
  | { readonly data: null; readonly error: null }
  | { readonly data: null; readonly error: ReturnType<typeof createMeshError> };

/** `error` is `null` when allowed; otherwise an `UNAUTHORIZED` that names the capability. */
export function gate(role: DeviceRole, capability: Capability): GateResult {
  return can(role, capability)
    ? { data: null, error: null }
    : {
        data: null,
        error: createMeshError(
          "UNAUTHORIZED",
          `A ${role} device cannot do this (${capability}). Ask an owner device.`,
        ),
      };
}

export const ROLE_LABEL: Readonly<Record<DeviceRole, string>> = {
  owner: "Owner",
  runner: "Runner",
  guest: "Guest",
};

export const ROLE_DESCRIPTION: Readonly<Record<DeviceRole, string>> = {
  owner: "Manages the workspace: approves devices, revokes, rotates the key and triggers runs.",
  runner: "Executes approved actions on this host. Cannot administer the workspace.",
  guest: "Views nodes and sends or copies inbox items. Cannot approve, revoke or run.",
};
