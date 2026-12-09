import type { DeviceProfile } from "@dev-mesh/application";

/** Platform a browser reports; `web` for anything that is not a phone. */
export function detectPlatform(userAgent: string): "android" | "ios" | "web" {
  if (/android/i.test(userAgent)) return "android";
  if (/iphone|ipad|ipod/i.test(userAgent)) return "ios";
  return "web";
}

/** A readable default the person can change before pairing, e.g. "Android browser". */
export function defaultDeviceName(userAgent: string): string {
  switch (detectPlatform(userAgent)) {
    case "android":
      return "Android browser";
    case "ios":
      return "iOS browser";
    default:
      return "Web browser";
  }
}

/** What this browser tells the workspace about itself when it asks to join. */
export function browserDeviceProfile(name: string, userAgent: string): DeviceProfile {
  return {
    name: name.trim() === "" ? defaultDeviceName(userAgent) : name.trim().slice(0, 64),
    platform: detectPlatform(userAgent),
    capabilities: [],
  };
}
