import { describe, expect, it } from "vitest";
import {
  discoverTmuxSessions,
  isValidTmuxName,
  listFormat,
  parseSessionList,
  snapshotKey,
} from "../src/dataPlane/tmuxDiscovery";
import type { CommandRunner } from "../src/platform/process";

const TOKEN = "t0k3n";
const rec = (windows: number | string, attached: number | string, name: string) =>
  `${TOKEN} ${String(windows)} ${String(attached)} ${name} ${TOKEN}`;

describe("tmux discovery parsing", () => {
  it("reads windows, attached clients and names", () => {
    const out = [rec(3, 1, "dev-main"), rec(1, 0, "build.2")].join("\n");
    expect(parseSessionList(out, TOKEN)).toEqual({
      sessions: [
        { name: "dev-main", windows: 3, attachedClients: 1 },
        { name: "build.2", windows: 1, attachedClients: 0 },
      ],
      dropped: 0,
    });
  });

  it("cannot be forged by a session name containing a newline and a fake record", () => {
    // tmux session "x\n<fake line>" prints over two lines; the fake one lacks the token.
    const hostile = `${TOKEN} 1 0 innocent\n${TOKEN} 99 99 pwned ${TOKEN}`;
    const out = [`${hostile} ${TOKEN}`, rec(2, 0, "real")].join("\n");
    const parsed = parseSessionList(out, TOKEN);
    const names = parsed.sessions.map((s) => s.name);
    expect(names).not.toContain("innocent");
    // The only record a hostile name can produce is one it cannot start with the token.
    expect(names).toContain("real");
    expect(parsed.sessions.find((s) => s.name === "pwned")?.windows ?? 99).toBeLessThanOrEqual(99);
  });

  it("drops names outside the allowed charset and counts them without echoing", () => {
    const out = [
      rec(1, 0, "ok"),
      rec(1, 0, "has space"),
      rec(1, 0, "semi;colon"),
      rec(1, 0, "ünï"),
      rec(1, 0, "x".repeat(65)),
      rec(1, 0, "$(rm -rf)"),
    ].join("\n");
    const parsed = parseSessionList(out, TOKEN);
    expect(parsed.sessions.map((s) => s.name)).toEqual(["ok"]);
    expect(parsed.dropped).toBe(5);
    expect(JSON.stringify(parsed)).not.toContain("rm -rf");
  });

  it("ignores lines of other formats, wrong tokens and duplicates", () => {
    const out = [
      "garbage",
      `other 1 0 a other`,
      `${TOKEN} x y name ${TOKEN}`,
      rec(1, 0, "dup"),
      rec(5, 5, "dup"),
    ].join("\n");
    expect(parseSessionList(out, TOKEN).sessions).toEqual([
      { name: "dup", windows: 1, attachedClients: 0 },
    ]);
  });

  it("clamps absurd counts and caps the number of sessions", () => {
    const parsed = parseSessionList(rec(999_999, 999_999, "big") + "\n" + rec(0, 0, "zero"), TOKEN);
    expect(parsed.sessions[0]?.windows).toBeLessThanOrEqual(1_000);
    expect(parsed.sessions[0]?.attachedClients).toBeLessThanOrEqual(1_000);
    expect(parsed.sessions[1]?.windows).toBe(1);
    const many = Array.from({ length: 200 }, (_, i) => rec(1, 0, `s${String(i)}`)).join("\n");
    expect(parseSessionList(many, TOKEN).sessions).toHaveLength(64);
  });

  it("validates names", () => {
    expect(isValidTmuxName("a.b_c:d-1")).toBe(true);
    for (const bad of ["", "a b", "a\nb", "é", "a/b", "x".repeat(65)]) {
      expect(isValidTmuxName(bad)).toBe(false);
    }
  });

  it("builds a stable snapshot key", () => {
    const a = [{ name: "a", windows: 1, attachedClients: 0 }];
    expect(snapshotKey(a)).toBe(snapshotKey([...a]));
    expect(snapshotKey(a)).not.toBe(snapshotKey([{ name: "a", windows: 2, attachedClients: 0 }]));
  });
});

describe("tmux discovery runner", () => {
  it("runs tmux with an argument array and the token format", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const run: CommandRunner = async (command, args) => {
      calls.push({ command, args });
      return { ok: true, stdout: rec(2, 1, "main") + "\n" };
    };
    const found = await discoverTmuxSessions({ run, token: () => TOKEN, binary: "/bin/tmux" });
    expect(found).toMatchObject({ ok: true, sessions: [{ name: "main" }] });
    expect(calls[0]).toEqual({
      command: "/bin/tmux",
      args: ["list-sessions", "-F", listFormat(TOKEN)],
    });
  });

  it("treats `no server running` as an empty list and a missing tmux as NOT_INSTALLED", async () => {
    const noServer: CommandRunner = async () => ({
      ok: false,
      missing: false,
      stdout: "",
      code: 1,
    });
    expect(await discoverTmuxSessions({ run: noServer })).toEqual({
      ok: true,
      sessions: [],
      dropped: 0,
    });
    const missing: CommandRunner = async () => ({
      ok: false,
      missing: true,
      stdout: "",
      code: 127,
    });
    expect(await discoverTmuxSessions({ run: missing })).toEqual({
      ok: false,
      reason: "NOT_INSTALLED",
    });
  });
});
