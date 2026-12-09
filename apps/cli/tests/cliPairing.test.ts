import { describe, expect, it } from "vitest";
import { buildInviteUri, parseInvite } from "@dev-mesh/application";
import { renderUnicodeCompact } from "uqr";
import { parseArgs, stringFlag } from "../src/args";
import { CLI_COMMANDS, formatHelp, runCli } from "../src/index";
import { CONVEX_URL_ENV, connectConvexHttp, resolveConvexUrl } from "../src/transport/convexClient";
import { isYes } from "../src/commands/pair";
import { TestDevice, newBackend } from "./support/harness";

describe("BYOC Convex URL resolution", () => {
  it("prefers --convex, then the environment, then the stored URL", () => {
    const env = { [CONVEX_URL_ENV]: "https://env.convex.cloud" };
    expect(
      resolveConvexUrl({ flag: "https://flag.convex.cloud", env, stored: "https://s.test" }).data,
    ).toBe("https://flag.convex.cloud");
    expect(resolveConvexUrl({ env, stored: "https://s.test" }).data).toBe(
      "https://env.convex.cloud",
    );
    expect(resolveConvexUrl({ env: {}, stored: "https://s.test" }).data).toBe("https://s.test");
  });

  it("normalizes trailing slashes and accepts a local self-hosted backend", () => {
    expect(resolveConvexUrl({ flag: "http://127.0.0.1:3210///" }).data).toBe(
      "http://127.0.0.1:3210",
    );
  });

  it("rejects plain http except for localhost and 127.0.0.1, wherever the URL comes from", () => {
    for (const url of [
      "http://mesh.example.com",
      "http://192.168.0.7:3210",
      "http://localhost.evil.test",
    ]) {
      expect(resolveConvexUrl({ flag: url }).error).toContain("https");
      expect(resolveConvexUrl({ env: { [CONVEX_URL_ENV]: url } }).error).toContain("https");
      expect(resolveConvexUrl({ stored: url }).error).toContain("https");
    }
    expect(resolveConvexUrl({ flag: "http://localhost:3210" }).data).toBe("http://localhost:3210");
  });

  it("refuses to open a network connection to a non-https URL", () => {
    expect(() => connectConvexHttp("http://mesh.example.com")).toThrow(/must be https/);
    expect(() => connectConvexHttp("https://mesh.example.convex.cloud")).not.toThrow();
    expect(() => connectConvexHttp("http://127.0.0.1:3210")).not.toThrow();
  });

  it("rejects missing and non-http(s) URLs with a clear message", () => {
    expect(resolveConvexUrl({ env: {} }).error).toContain("--convex");
    expect(resolveConvexUrl({ flag: "file:///etc/passwd" }).error).toContain("Invalid Convex URL");
    expect(resolveConvexUrl({ flag: "not a url" }).error).toContain("Invalid Convex URL");
  });
});

describe("argument parsing", () => {
  it("parses commands, positionals and both flag spellings", () => {
    const parsed = parseArgs([
      "join",
      "ABCD-EFGH",
      "--convex",
      "https://x.test",
      "--name=box",
      "--force",
    ]);
    expect(parsed.error).toBeNull();
    const args = parsed.data!;
    expect(args.command).toBe("join");
    expect(args.positionals).toEqual(["ABCD-EFGH"]);
    expect(stringFlag(args, "convex")).toBe("https://x.test");
    expect(stringFlag(args, "name")).toBe("box");
    expect(args.flags.get("force")).toBe(true);
  });

  it("rejects unknown flags and value flags without a value", () => {
    expect(parseArgs(["init", "--convx", "u"]).error).toContain("Unknown flag");
    expect(parseArgs(["init", "--convex"]).error).toContain("needs a value");
    expect(parseArgs(["init", "--convex", "--force"]).error).toContain("needs a value");
  });
});

describe("QR invite", () => {
  it("roundtrips code and BYOC URL through the devmesh:// URI", () => {
    const uri = buildInviteUri({
      convexUrl: "https://mesh.example.convex.cloud",
      code: "ABCD-EFGH",
    });
    expect(uri.startsWith("devmesh://join?")).toBe(true);
    expect(parseInvite(uri).data).toEqual({
      code: "ABCD-EFGH",
      convexUrl: "https://mesh.example.convex.cloud",
    });
  });

  it("renders the invite as a multi-line terminal QR", () => {
    const qr = renderUnicodeCompact(
      buildInviteUri({ convexUrl: "https://x.test", code: "ABCD-EFGH" }),
    );
    expect(qr.split("\n").length).toBeGreaterThan(10);
    expect(qr).toMatch(/[▀▄█]/);
  });

  it("accepts a sloppily typed bare code and refuses garbage", () => {
    expect(parseInvite(" abcd efgh ").data?.code).toBe("ABCD-EFGH");
    expect(parseInvite("nope").error?.code).toBe("INVALID_INPUT");
    expect(parseInvite("devmesh://join?c=ABCD-EFGH&u=ftp%3A%2F%2Fx&v=1").error?.code).toBe(
      "INVALID_INPUT",
    );
  });
});

describe("SAS confirmation prompt", () => {
  it("approves only on an explicit yes", () => {
    for (const yes of ["y", "Y", "yes", " YES "]) expect(isYes(yes)).toBe(true);
    for (const no of ["", "n", "no", "yep", "1234", "ok"]) expect(isYes(no)).toBe(false);
  });
});

describe("help and routing", () => {
  it("lists every Stage 1 command", () => {
    const help = formatHelp();
    for (const name of ["init", "pair", "join", "devices", "revoke", "rotate-key", "sync-key"]) {
      expect(CLI_COMMANDS.map((c) => c.name)).toContain(name);
      expect(help).toContain(name);
    }
  });

  it("prints help without arguments and fails on unknown commands", async () => {
    const device = new TestDevice("help", newBackend());
    try {
      expect(await device.run()).toBe(0);
      expect(device.stdout.join("\n")).toContain("Usage: dev-mesh <command> [options]");
      expect(await device.run("bogus")).toBe(2);
      expect(device.stderr.join("\n")).toContain('unknown command "bogus"');
      expect(await device.run("init")).toBe(2);
      expect(device.stderr.join("\n")).toContain("--convex");
      expect(await device.run("devices")).toBe(1);
      expect(device.stderr.join("\n")).toContain("dev-mesh init");
    } finally {
      device.dispose();
    }
  });

  it("exports the runner used by the bin entry", () => {
    expect(typeof runCli).toBe("function");
  });
});
