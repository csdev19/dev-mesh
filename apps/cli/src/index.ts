#!/usr/bin/env bun
import { CRYPTO_PROTOCOL_VERSION } from "@dev-mesh/crypto";
import type { Result } from "@dev-mesh/domain/types";

export interface CliCommandSpec {
  readonly name: string;
  readonly description: string;
}

/**
 * Top-level Dev Mesh CLI commands.
 */
export const CLI_COMMANDS: readonly CliCommandSpec[] = [
  { name: "init", description: "Initialize local device identity and mesh config" },
  { name: "up", description: "Start the local agent and connect to the mesh control plane" },
  { name: "pair", description: "Generate a one-time pairing token for another device" },
  { name: "join", description: "Join an existing mesh using a pairing token" },
  { name: "clip", description: "Send or inspect end-to-end encrypted inbox snippets" },
  { name: "run", description: "Invoke a declared action on a paired device" },
  { name: "status", description: "Display device identity, paired peers, and connection state" },
] as const;

/**
 * Render usage and command summary text for the Dev Mesh CLI.
 */
export function formatHelp(): string {
  const commandLines = CLI_COMMANDS.map((cmd) => `  ${cmd.name.padEnd(10)} ${cmd.description}`);
  return [
    `dev-mesh (protocol v${String(CRYPTO_PROTOCOL_VERSION)})`,
    "",
    "Usage: dev-mesh <command> [options]",
    "",
    "Commands:",
    ...commandLines,
    "",
    "Run `dev-mesh --help` to display this usage guide.",
  ].join("\n");
}

/**
 * Parse CLI arguments and execute the matching stub command.
 */
export function runCli(
  argv: readonly string[],
  io: { writeOut: (line: string) => void; writeErr: (line: string) => void } = {
    writeOut: (line) => console.log(line),
    writeErr: (line) => console.error(line),
  },
): Result<number, string> {
  const command = argv[0];

  if (!command || command === "help" || command === "--help" || command === "-h") {
    io.writeOut(formatHelp());
    return { data: 0, error: null };
  }

  const matched = CLI_COMMANDS.find((entry) => entry.name === command);
  if (!matched) {
    io.writeErr(`Unknown command: ${command}`);
    io.writeOut(formatHelp());
    return { data: null, error: `Unknown command: ${command}` };
  }

  io.writeOut(`dev-mesh ${matched.name}: scaffold stub (not yet implemented)`);
  return { data: 0, error: null };
}

if (import.meta.main) {
  const result = runCli(process.argv.slice(2));
  process.exitCode = result.error === null ? result.data : 1;
}
