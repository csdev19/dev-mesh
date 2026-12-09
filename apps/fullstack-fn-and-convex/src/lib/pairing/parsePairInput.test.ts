import { describe, expect, it } from "vitest";
import { detectPlatform, browserDeviceProfile } from "./deviceProfile";
import {
  backendHost,
  formatCodeInput,
  isCompleteCode,
  needsBackendConfirmation,
  parsePairInput,
  type PairInput,
} from "./parsePairInput";

const DEFAULT_URL = "https://hosted-123.convex.cloud";

describe("parsePairInput with an invite link (QR payload)", () => {
  it("extracts the code and the BYOC URL from devmesh://join", () => {
    const result = parsePairInput(
      "devmesh://join?c=ABCD-EFGH&u=https%3A%2F%2Fmine-9.convex.cloud&v=1",
      { defaultConvexUrl: DEFAULT_URL },
    );
    expect(result).toEqual({
      data: { code: "ABCD-EFGH", convexUrl: "https://mine-9.convex.cloud", urlFromInvite: true },
      error: null,
    });
  });

  it("prefers the invite URL over the custom field and the default", () => {
    const result = parsePairInput(
      "devmesh://join?c=ABCD-EFGH&u=https%3A%2F%2Fmine-9.convex.cloud",
      {
        defaultConvexUrl: DEFAULT_URL,
        customConvexUrl: "https://other.convex.cloud",
      },
    );
    expect(result.data?.convexUrl).toBe("https://mine-9.convex.cloud");
  });

  it("strips a trailing slash and tolerates a sloppy code", () => {
    const result = parsePairInput(
      "devmesh://join?c=abcd-efgh&u=https%3A%2F%2Fmine-9.convex.cloud%2F",
    );
    expect(result.data).toMatchObject({
      code: "ABCD-EFGH",
      convexUrl: "https://mine-9.convex.cloud",
    });
  });

  it("accepts http only for localhost", () => {
    const local = parsePairInput("devmesh://join?c=ABCD-EFGH&u=http%3A%2F%2Flocalhost%3A3210");
    expect(local.data?.convexUrl).toBe("http://localhost:3210");
    const remote = parsePairInput("devmesh://join?c=ABCD-EFGH&u=http%3A%2F%2Fevil.example.com");
    expect(remote.data).toBeNull();
    expect(remote.error).toMatch(/https/);
  });

  it("rejects an invite with a bad code or an unknown version", () => {
    expect(
      parsePairInput("devmesh://join?c=NOPE&u=https%3A%2F%2Fa.convex.cloud").error,
    ).toBeTruthy();
    expect(
      parsePairInput("devmesh://join?c=ABCD-EFGH&u=https%3A%2F%2Fa.convex.cloud&v=9").error,
    ).toBeTruthy();
  });
});

describe("parsePairInput with a typed code", () => {
  it("normalises the code and uses the build default URL", () => {
    expect(parsePairInput("  abcd efgh ", { defaultConvexUrl: DEFAULT_URL })).toEqual({
      data: { code: "ABCD-EFGH", convexUrl: DEFAULT_URL, urlFromInvite: false },
      error: null,
    });
  });

  it("applies the Crockford aliases (O to 0, I and L to 1)", () => {
    const result = parsePairInput("OOOO-IL1L", { defaultConvexUrl: DEFAULT_URL });
    expect(result.data?.code).toBe("0000-1111");
  });

  it("uses the custom URL over the default", () => {
    const result = parsePairInput("ABCD-EFGH", {
      defaultConvexUrl: DEFAULT_URL,
      customConvexUrl: " https://byoc.convex.cloud/ ",
    });
    expect(result.data?.convexUrl).toBe("https://byoc.convex.cloud");
  });

  it("rejects a non-https custom URL but allows localhost", () => {
    const bad = parsePairInput("ABCD-EFGH", { customConvexUrl: "http://evil.example.com" });
    expect(bad.data).toBeNull();
    expect(bad.error).toMatch(/https/);
    expect(
      parsePairInput("ABCD-EFGH", { customConvexUrl: "http://127.0.0.1:3210" }).data,
    ).toMatchObject({
      convexUrl: "http://127.0.0.1:3210",
    });
    expect(parsePairInput("ABCD-EFGH", { customConvexUrl: "not a url" }).data).toBeNull();
  });

  it("asks for a URL when neither the build nor the person supplies one", () => {
    const result = parsePairInput("ABCD-EFGH", { defaultConvexUrl: null });
    expect(result.data).toBeNull();
    expect(result.error).toMatch(/Convex URL/);
  });

  it("rejects empty input and malformed codes", () => {
    expect(parsePairInput("   ").error).toBeTruthy();
    expect(parsePairInput("ABC", { defaultConvexUrl: DEFAULT_URL }).error).toMatch(/XXXX-XXXX/);
    expect(parsePairInput("UUUU-UUUU", { defaultConvexUrl: DEFAULT_URL }).data).toBeNull();
  });
});

describe("manual code field", () => {
  it("masks as XXXX-XXXX while typing and caps at 8 characters", () => {
    expect(formatCodeInput("ab")).toBe("AB");
    expect(formatCodeInput("abcde")).toBe("ABCD-E");
    expect(formatCodeInput("abcd-efgh-extra")).toBe("ABCD-EFGH");
    expect(formatCodeInput("ab cd!efgh")).toBe("ABCD-EFGH");
  });

  it("leaves a pasted invite link untouched", () => {
    const link = "devmesh://join?c=ABCD-EFGH&u=https%3A%2F%2Fa.convex.cloud";
    expect(formatCodeInput(link)).toBe(link);
  });

  it("knows when a code is complete", () => {
    expect(isCompleteCode("ABCD-EFGH")).toBe(true);
    expect(isCompleteCode("ABCD")).toBe(false);
  });
});

describe("device profile", () => {
  it("detects the platform and names an unnamed device", () => {
    expect(detectPlatform("Mozilla/5.0 (Linux; Android 15; Pixel 9 Pro XL)")).toBe("android");
    expect(detectPlatform("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)")).toBe("ios");
    expect(detectPlatform("Mozilla/5.0 (X11; Linux x86_64)")).toBe("web");
    expect(browserDeviceProfile("  ", "Android")).toMatchObject({
      name: "Android browser",
      platform: "android",
    });
    expect(browserDeviceProfile("m5", "Mac")).toMatchObject({ name: "m5", platform: "web" });
  });
});

describe("needsBackendConfirmation", () => {
  const invite = (url: string) =>
    parsePairInput(`devmesh://join?c=ABCD-EFGH&u=${encodeURIComponent(url)}`, {
      defaultConvexUrl: DEFAULT_URL,
    }).data as PairInput;

  it("asks for confirmation when an invite names an unknown backend", () => {
    expect(needsBackendConfirmation(invite("https://evil-1.convex.cloud"), [DEFAULT_URL])).toBe(
      true,
    );
    expect(backendHost("https://evil-1.convex.cloud/")).toBe("evil-1.convex.cloud");
  });

  it("does not ask when the invite names the stored or the built-in deployment", () => {
    expect(
      needsBackendConfirmation(invite("https://mine-9.convex.cloud/"), [
        null,
        "https://mine-9.convex.cloud",
      ]),
    ).toBe(false);
    expect(needsBackendConfirmation(invite(DEFAULT_URL), [undefined, DEFAULT_URL])).toBe(false);
  });

  it("does not ask for a typed code, whose URL the person chose", () => {
    const typed = parsePairInput("ABCD-EFGH", { defaultConvexUrl: DEFAULT_URL }).data as PairInput;
    expect(typed.urlFromInvite).toBe(false);
    expect(needsBackendConfirmation(typed, [])).toBe(false);
  });
});
