#!/usr/bin/env bun
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { CRYPTO_PROTOCOL_VERSION } from "@dev-mesh/crypto";
import { parseArgs } from "./args";
import { actionsCommand } from "./commands/actions";
import { approveCommand } from "./commands/approve";
import { trustCommand } from "./commands/trust";
import { exposeCommand } from "./commands/expose";
import { sessionsCommand } from "./commands/sessions";
import { unexposeCommand } from "./commands/unexpose";
import { devicesCommand } from "./commands/devices";
import { EXIT_FAILURE, EXIT_OK, EXIT_USAGE } from "./commands/common";
import { clipCommand } from "./commands/clip";
import { initCommand } from "./commands/init";
import { inboxCommand } from "./commands/inbox";
import { joinCommand } from "./commands/join";
import { pairCommand } from "./commands/pair";
import { revokeCommand } from "./commands/revoke";
import { runCommand } from "./commands/run";
import { rotateKeyCommand } from "./commands/rotateKey";
import { statusCommand } from "./commands/status";
import { syncKeyCommand } from "./commands/syncKey";
import { upCommand } from "./commands/up";
import { detectHostProfile, type CliContext, type CliIo } from "./context";
import { createPlatformServices } from "./platform";
import { sanitizeForTerminal } from "./sanitize";
import { connectConvexHttp, connectConvexLive } from "./transport/convexClient";

export interface CliCommandSpec {
  readonly name: string;
  readonly usage: string;
  readonly description: string;
}

/** Every command the CLI understands, in help order. */
export const CLI_COMMANDS: readonly CliCommandSpec[] = [
  {
    name: "init",
    usage: "init [--convex <url>] [--name <label>] [--workspace <name>] [--force]",
    description: "Create a workspace; this device becomes its owner",
  },
  {
    name: "pair",
    usage: "pair [--no-qr] [--role runner|guest|owner]",
    description: "Open a 5-minute pairing window and approve the joining device",
  },
  {
    name: "join",
    usage: "join <code|link> [--convex <url>] [--name <label>] [--force]",
    description: "Join an existing mesh with a pairing code",
  },
  { name: "devices", usage: "devices", description: "List the devices of the workspace" },
  {
    name: "trust",
    usage: "trust <deviceId>",
    description:
      "Pin another owner device's signing key here, after comparing its fingerprint, so its runs are accepted",
  },
  {
    name: "revoke",
    usage: "revoke <deviceId> [--rotate]",
    description: "Revoke a device (owner only)",
  },
  { name: "rotate-key", usage: "rotate-key", description: "Rotate the workspace key (owner only)" },
  {
    name: "sync-key",
    usage: "sync-key",
    description: "Pick up a workspace key rotated by the owner",
  },
  {
    name: "clip",
    usage: "clip [--tag <project>] [--ttl <duration>] [--force]",
    description: "Send piped text, or the clipboard, to the encrypted Mesh Inbox",
  },
  {
    name: "inbox",
    usage: "inbox [--limit <n>] | inbox copy|pin|rm <id|index> [--stdout]",
    description: "List decrypted inbox items; copy one to the clipboard, pin or delete it",
  },
  {
    name: "status",
    usage: "status",
    description: "Show which devices are online, their last telemetry and the recent action runs",
  },
  {
    name: "up",
    usage: "up",
    description:
      "Run the daemon: presence, telemetry and the queue of signed action runs for this device",
  },
  {
    name: "actions",
    usage:
      "actions sync [--force] | add <slug> --exe <path> [--arg=<t> ...] ... | list | rm <slug> | policy",
    description:
      "Manage the actions approved on this machine, publish them (sync) and set the host policy",
  },
  {
    name: "approve",
    usage: "approve [<actionId|slug>]",
    description: "Review remote edits of this machine's actions (diff) and approve them",
  },
  {
    name: "run",
    usage: "run <device> <slug> [--param k=v ...] [--wait]",
    description:
      "Trigger an approved action on another device (owner only); --wait shows the output",
  },
  {
    name: "expose",
    usage: "expose <port> [--label <text>] [--tag <project>] [--path </name>] [--allow-privileged]",
    description:
      "Publish a local port at an https:// URL on your tailnet (Tailscale Serve, never Funnel) and list it in the web app",
  },
  {
    name: "unexpose",
    usage: "unexpose <port> | unexpose --all",
    description: "Stop publishing an exposed port and remove it from the web app",
  },
  {
    name: "sessions",
    usage: "sessions [--local]",
    description:
      "List the tmux sessions and previews devices advertise; --local shows this machine's sessions and what the policy allows",
  },
] as const;

type Command = (
  args: NonNullable<ReturnType<typeof parseArgs>["data"]>,
  ctx: CliContext,
) => Promise<number>;

const HANDLERS: Readonly<Record<string, Command>> = {
  init: initCommand,
  pair: pairCommand,
  join: joinCommand,
  devices: devicesCommand,
  trust: trustCommand,
  revoke: revokeCommand,
  "rotate-key": rotateKeyCommand,
  "sync-key": syncKeyCommand,
  clip: clipCommand,
  inbox: inboxCommand,
  status: statusCommand,
  up: upCommand,
  actions: actionsCommand,
  approve: approveCommand,
  run: runCommand,
  expose: exposeCommand,
  unexpose: unexposeCommand,
  sessions: sessionsCommand,
};

/** Render usage and command summary text for the Dev Mesh CLI. */
export function formatHelp(): string {
  const lines = CLI_COMMANDS.map((cmd) => `  ${cmd.usage}\n      ${cmd.description}`);
  return [
    `dev-mesh (protocol v${String(CRYPTO_PROTOCOL_VERSION)})`,
    "",
    "Usage: dev-mesh <command> [options]",
    "",
    "Commands:",
    ...lines,
    "",
    "Control plane: --convex <url>, or DEV_MESH_CONVEX_URL. State lives in $HOME/.dev-mesh/.",
  ].join("\n");
}

/**
 * Last line of defence: nothing a command prints reaches the terminal with a
 * control, escape or bidi character in it, whichever remote string put it
 * there. Dangerous characters are shown as visible `\u{hex}` escapes.
 */
export function withSafeIo(ctx: CliContext): CliContext {
  return {
    ...ctx,
    io: {
      out: (line) => ctx.io.out(sanitizeForTerminal(line)),
      err: (line) => ctx.io.err(sanitizeForTerminal(line)),
      prompt: (question) => ctx.io.prompt(sanitizeForTerminal(question)),
    },
  };
}

/** Parses `argv`, runs the command and returns the process exit code. Never throws. */
export async function runCli(argv: readonly string[], rawCtx: CliContext): Promise<number> {
  const ctx = withSafeIo(rawCtx);
  const parsed = parseArgs(argv);
  if (parsed.error !== null) {
    ctx.io.err(`error: ${parsed.error}`);
    return EXIT_USAGE;
  }
  const args = parsed.data;
  if (args.command === undefined || args.command === "help" || args.flags.has("help")) {
    ctx.io.out(formatHelp());
    return EXIT_OK;
  }
  const handler = HANDLERS[args.command];
  if (handler === undefined) {
    ctx.io.err(`error: unknown command "${args.command}"`);
    ctx.io.out(formatHelp());
    return EXIT_USAGE;
  }
  try {
    return await handler(args, ctx);
  } catch (error) {
    // Transport failures (offline, bad URL) and local I/O errors land here.
    ctx.io.err(`error: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
}

function terminalIo(): CliIo {
  return {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    prompt: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } catch {
        return "";
      } finally {
        rl.close();
      }
    },
  };
}

export function createContext(env: Readonly<Record<string, string | undefined>>): CliContext {
  return {
    env,
    home: env.HOME && env.HOME.length > 0 ? env.HOME : homedir(),
    io: terminalIo(),
    connect: connectConvexHttp,
    connectLive: connectConvexLive,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pollIntervalMs: 1000,
    now: () => Date.now(),
    hostProfile: detectHostProfile,
    platform: createPlatformServices(env),
  };
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2), createContext(process.env));
}
