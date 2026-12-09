import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CommandRunner, RunResult } from "../src/platform/process";
import {
  TailscaleServe,
  interpretStatus,
  mountUrl,
  mountWssUrl,
  validateMountPath,
} from "../src/dataPlane/tailscaleServe";

const DNS = "box.tail1234.ts.net";
const RUNNING = {
  BackendState: "Running",
  Self: { DNSName: `${DNS}.` },
  CertDomains: [DNS],
};

interface Call {
  command: string;
  args: readonly string[];
}

function runner(respond: (args: readonly string[]) => RunResult): {
  run: CommandRunner;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    run: async (command, args) => {
      calls.push({ command, args });
      return respond(args);
    },
  };
}

const ok = (stdout = ""): RunResult => ({ ok: true, stdout });
const fail = (stderr = "", code = 1): RunResult => ({
  ok: false,
  missing: false,
  stdout: "",
  code,
  stderr,
});

describe("tailscale probe", () => {
  it("accepts a running node whose name has an HTTPS certificate", () => {
    expect(interpretStatus(RUNNING)).toEqual({ ok: true, dnsName: DNS });
  });

  it("refuses when the tailnet has no HTTPS certificates (CertDomains empty)", () => {
    const probe = interpretStatus({ ...RUNNING, CertDomains: [] });
    expect(probe).toMatchObject({ ok: false, reason: "HTTPS_DISABLED" });
    expect(interpretStatus({ ...RUNNING, CertDomains: null })).toMatchObject({
      reason: "HTTPS_DISABLED",
    });
    expect(interpretStatus({ ...RUNNING, CertDomains: ["other.ts.net"] })).toMatchObject({
      reason: "HTTPS_DISABLED",
    });
  });

  it("refuses a stopped node, a missing name and a name outside ts.net", () => {
    expect(interpretStatus({ ...RUNNING, BackendState: "NeedsLogin" })).toMatchObject({
      reason: "NOT_RUNNING",
    });
    expect(interpretStatus({ BackendState: "Running", Self: {} })).toMatchObject({
      reason: "NO_DNS_NAME",
    });
    expect(
      interpretStatus({ BackendState: "Running", Self: { DNSName: "evil.example.com." } }),
    ).toMatchObject({ reason: "NO_DNS_NAME" });
    expect(interpretStatus("garbage")).toMatchObject({ ok: false });
  });

  it("reports a missing CLI, an unreadable answer and a failing status", async () => {
    const missing = new TailscaleServe({
      run: async () => ({ ok: false, missing: true, stdout: "", code: 127 }),
    });
    expect(await missing.probe()).toMatchObject({ ok: false, reason: "NOT_INSTALLED" });
    const garbage = new TailscaleServe({ run: async () => ok("not json") });
    expect(await garbage.probe()).toMatchObject({ reason: "UNREADABLE" });
    const failing = new TailscaleServe({ run: async () => fail() });
    expect(await failing.probe()).toMatchObject({ reason: "NOT_RUNNING" });
  });

  it("only ever runs read-only status for the probe", async () => {
    const r = runner(() => ok(JSON.stringify(RUNNING)));
    expect(await new TailscaleServe(r).probe()).toEqual({ ok: true, dnsName: DNS });
    expect(r.calls).toEqual([{ command: "tailscale", args: ["status", "--json"] }]);
  });
});

describe("tailscale serve and teardown", () => {
  it("serves a preview at the root of its own HTTPS port", async () => {
    const r = runner(() => ok());
    const ts = new TailscaleServe(r);
    expect(
      await ts.serve({ httpsPort: 8443, path: "/" }, { host: "127.0.0.1", port: 3000 }),
    ).toEqual({ ok: true });
    expect(r.calls[0]?.args).toEqual([
      "serve",
      "--yes",
      "--bg",
      "--https=8443",
      "http://127.0.0.1:3000",
    ]);
  });

  it("mounts the PTY bridge under a path, over IPv6 loopback when that is where the app is", async () => {
    const r = runner(() => ok());
    const ts = new TailscaleServe({ ...r, binary: "/opt/tailscale" });
    await ts.serve({ httpsPort: 443, path: "/mesh-pty" }, { host: "::1", port: 47821 });
    expect(r.calls[0]).toEqual({
      command: "/opt/tailscale",
      args: ["serve", "--yes", "--bg", "--https=443", "--set-path=/mesh-pty", "http://[::1]:47821"],
    });
  });

  it("tears a mount down with `off` and treats a mount already gone as success", async () => {
    const r = runner(() => ok());
    const ts = new TailscaleServe(r);
    expect(await ts.unserve({ httpsPort: 8443, path: "/" })).toEqual({ ok: true });
    expect(r.calls[0]?.args).toEqual(["serve", "--yes", "--https=8443", "off"]);
    expect(r.calls[0]?.args.at(-1)).toBe("off");

    const gone = new TailscaleServe({
      run: async () => fail("error: handler does not exist"),
    });
    expect(await gone.unserve({ httpsPort: 443, path: "/mesh-pty" })).toEqual({ ok: true });
    const broken = new TailscaleServe({ run: async () => fail("permission denied") });
    expect(await broken.unserve({ httpsPort: 443, path: "/x" })).toMatchObject({ ok: false });
  });

  it("refuses ports and paths that could change the command", async () => {
    const r = runner(() => ok());
    const ts = new TailscaleServe(r);
    for (const mount of [
      { httpsPort: 444, path: "/" },
      { httpsPort: 443, path: "/a b" },
      { httpsPort: 443, path: "/../x" },
      { httpsPort: 443, path: "x" },
      { httpsPort: 443, path: "/a//b" },
      { httpsPort: 443, path: "/--bg" + ";rm" },
    ]) {
      expect(await ts.serve(mount, { host: "127.0.0.1", port: 3000 })).toMatchObject({ ok: false });
    }
    expect(
      await ts.serve({ httpsPort: 443, path: "/" }, { host: "127.0.0.1", port: 70_000 }),
    ).toMatchObject({
      ok: false,
    });
    expect(r.calls).toHaveLength(0);
  });

  it("builds https and wss URLs", () => {
    expect(mountUrl(DNS, { httpsPort: 443, path: "/" })).toBe(`https://${DNS}/`);
    expect(mountUrl(DNS, { httpsPort: 8443, path: "/" })).toBe(`https://${DNS}:8443/`);
    expect(mountUrl(DNS, { httpsPort: 443, path: "/app" })).toBe(`https://${DNS}/app/`);
    expect(mountWssUrl(DNS, { httpsPort: 443, path: "/mesh-pty" })).toBe(`wss://${DNS}/mesh-pty`);
    expect(validateMountPath("/ok/path-1")).toBeNull();
    expect(validateMountPath("/no spaces")).not.toBeNull();
  });
});

describe("never public: tailscale funnel", () => {
  it("is refused by the wrapper itself", async () => {
    const r = runner(() => ok());
    const ts = new TailscaleServe(r) as unknown as { exec(args: string[], ms: number): unknown };
    expect(() => ts.exec(["funnel", "443", "on"], 1)).toThrow(/Refusing/);
    expect(() => ts.exec(["serve", "--funnel"], 1)).toThrow(/Refusing/);
    expect(() => ts.exec(["cert", "x"], 1)).toThrow(/Refusing/);
    expect(r.calls).toHaveLength(0);
  });

  it("is not called anywhere in the CLI sources (comments stripped)", () => {
    const root = join(__dirname, "..", "src");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith(".ts")) files.push(path);
      }
    };
    walk(root);
    expect(files.length).toBeGreaterThan(20);
    const offenders: string[] = [];
    for (const file of files) {
      const code = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      // A quoted `funnel` argument, or `tailscale funnel` in a string or template.
      if (/["'`]funnel["'`]|tailscale\s+funnel|--funnel|["'`]funnel\s/i.test(code)) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
