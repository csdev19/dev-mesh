import { describe, expect, it } from "vitest";
import { clipboardCandidates, createClipboard } from "../src/platform/clipboard";
import type { CommandRunner, RunResult } from "../src/platform/process";

const wayland = { WAYLAND_DISPLAY: "wayland-0" };
const x11 = { DISPLAY: ":0" };

const names = (op: "read" | "write", platform: NodeJS.Platform, env = {}) =>
  clipboardCandidates(op, { platform, env }).map((c) => c.command);

describe("clipboard command selection per OS", () => {
  it("uses pbpaste and pbcopy on macOS", () => {
    expect(names("read", "darwin")).toEqual(["pbpaste"]);
    expect(names("write", "darwin")).toEqual(["pbcopy"]);
  });

  it("prefers wl-paste --no-newline and wl-copy on Wayland, with xclip then xsel behind them", () => {
    expect(names("read", "linux", wayland)).toEqual(["wl-paste", "xclip", "xsel"]);
    expect(names("write", "linux", wayland)).toEqual(["wl-copy", "xclip", "xsel"]);
    expect(clipboardCandidates("read", { platform: "linux", env: wayland })[0]?.args).toEqual([
      "--no-newline",
    ]);
    expect(clipboardCandidates("read", { platform: "linux", env: wayland })[1]?.args).toEqual([
      "-o",
      "-selection",
      "clipboard",
    ]);
  });

  it("recognizes Wayland through XDG_SESSION_TYPE too, and prefers xclip on X11", () => {
    expect(names("read", "linux", { XDG_SESSION_TYPE: "wayland" })[0]).toBe("wl-paste");
    expect(names("read", "linux", x11)).toEqual(["xclip", "xsel", "wl-paste"]);
    expect(names("write", "linux", x11)[0]).toBe("xclip");
  });

  it("uses PowerShell Get-Clipboard and Set-Clipboard on Windows", () => {
    const [read] = clipboardCandidates("read", { platform: "win32", env: {} });
    const [write] = clipboardCandidates("write", { platform: "win32", env: {} });
    expect(read?.command).toBe("powershell.exe");
    expect(read?.args.join(" ")).toContain("Get-Clipboard");
    expect(write?.args.join(" ")).toContain("Set-Clipboard");
  });

  it("marks the forking writers as detached so their pipes cannot hang the CLI", () => {
    const writers = clipboardCandidates("write", { platform: "linux", env: wayland });
    expect(writers.every((writer) => writer.detached === true)).toBe(true);
  });
});

function fakeRunner(available: Record<string, RunResult>) {
  const calls: { command: string; args: readonly string[]; input?: string }[] = [];
  const run: CommandRunner = async (command, args, options) => {
    calls.push({ command, args, input: options?.input });
    return available[command] ?? { ok: false, missing: true, stdout: "", code: -1 };
  };
  return { run, calls };
}

describe("createClipboard", () => {
  it("reads through the first tool that exists, skipping missing ones", async () => {
    const { run, calls } = fakeRunner({ xclip: { ok: true, stdout: "from xclip" } });
    const clipboard = createClipboard(run, { platform: "linux", env: wayland });
    expect(await clipboard.read()).toEqual({ data: "from xclip", error: null });
    expect(calls.map((c) => c.command)).toEqual(["wl-paste", "xclip"]);
  });

  it("writes the text through stdin, never as an argument", async () => {
    const { run, calls } = fakeRunner({ "wl-copy": { ok: true, stdout: "" } });
    const clipboard = createClipboard(run, { platform: "linux", env: wayland });
    expect(await clipboard.write("secret text")).toEqual({ error: null });
    expect(calls[0]).toEqual({ command: "wl-copy", args: [], input: "secret text" });
  });

  it("explains how to proceed when no tool exists", async () => {
    const { run } = fakeRunner({});
    const read = await createClipboard(run, { platform: "linux", env: wayland }).read();
    expect(read.error).toContain("wl-clipboard");
    expect(read.error).toContain("echo");
    const write = await createClipboard(run, { platform: "darwin", env: {} }).write("x");
    expect(write.error).toContain("pbcopy");
  });

  it("reports a tool that exists but fails (empty clipboard) instead of claiming it is missing", async () => {
    const { run } = fakeRunner({ "wl-paste": { ok: false, missing: false, stdout: "", code: 1 } });
    const read = await createClipboard(run, { platform: "linux", env: wayland }).read();
    expect(read).toEqual({ data: null, error: "wl-paste failed (exit 1)" });
  });
});
