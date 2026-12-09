import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const has = (command: string): boolean =>
  spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;
const hasTmux = spawnSync("tmux", ["-V"], { stdio: "ignore" }).status === 0;

/**
 * The production pieces the unit tests replace with fakes (Bun's native PTY, Bun.serve,
 * a real tmux) run together in a Bun subprocess over an isolated tmux socket.
 * Skipped where bun or tmux is not installed.
 */
describe.skipIf(!has("bun") || !hasTmux)("PTY bridge smoke test (real tmux, Bun PTY)", () => {
  it("attaches, carries a command through, resizes, and detaches without killing tmux", () => {
    const result = spawnSync("bun", [join(__dirname, "smoke", "bridgeSmoke.ts")], {
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, TMUX: "" },
    });
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("SMOKE-OK");
    expect(result.status).toBe(0);
  }, 70_000);
});
