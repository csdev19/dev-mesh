import { describe, expect, it } from "vitest";
import { CLI_COMMANDS, formatHelp, runCli } from "../src/index";

describe("@dev-mesh/cli", () => {
  it("lists all planned mesh commands in help output", () => {
    const help = formatHelp();
    const expectedCommands = ["init", "up", "pair", "join", "clip", "run", "status"];

    expect(CLI_COMMANDS.map((cmd) => cmd.name)).toEqual(expectedCommands);
    for (const command of expectedCommands) {
      expect(help).toContain(command);
    }
  });

  it("prints help and succeeds when invoked without arguments", () => {
    const out: string[] = [];
    const err: string[] = [];

    const result = runCli([], {
      writeOut: (line) => out.push(line),
      writeErr: (line) => err.push(line),
    });

    expect(result).toEqual({ data: 0, error: null });
    expect(err).toHaveLength(0);
    expect(out.join("\n")).toContain("Usage: dev-mesh <command> [options]");
  });

  it("returns failure for unknown commands", () => {
    const out: string[] = [];
    const err: string[] = [];

    const result = runCli(["bogus"], {
      writeOut: (line) => out.push(line),
      writeErr: (line) => err.push(line),
    });

    expect(result.error).toContain("Unknown command: bogus");
    expect(err[0]).toContain("Unknown command: bogus");
  });
});
