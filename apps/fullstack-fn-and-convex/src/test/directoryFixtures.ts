import type { DirectoryPreview, DirectorySession } from "../lib/control-plane/controlPlane";

export const TS_URL = "wss://goodspeed.tail1234.ts.net/mesh-pty";
export const RELAY_URL = "wss://relay.example.com/rooms-base";

export function makeSession(over: Partial<DirectorySession> = {}): DirectorySession {
  return {
    id: "ses_1",
    deviceId: "dev_host",
    tmuxName: "main",
    windows: 2,
    attachedClients: 1,
    transport: "tailscale_serve",
    endpointUrl: TS_URL,
    updatedAt: 1_800_000_000_000,
    ...over,
  };
}

export function makePreview(over: Partial<DirectoryPreview> = {}): DirectoryPreview {
  return {
    id: "pre_1",
    deviceId: "dev_host",
    localPort: 5173,
    label: "Vite dev server",
    projectTag: "dev-mesh",
    transport: "tailscale_serve",
    httpsUrl: "https://goodspeed.tail1234.ts.net",
    active: true,
    updatedAt: 1_800_000_000_000,
    ...over,
  };
}
