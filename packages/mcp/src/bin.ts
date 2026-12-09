#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { McpControlPlane } from "./controlPlane";
import { connectConvexHttp } from "./convexLike";
import { loadCredentials, resolveHome } from "./credentials";
import { loadPolicy } from "./policy";
import { createServer } from "./server";

/** stdout carries the MCP protocol; every diagnostic goes to stderr. */
function log(line: string): void {
  process.stderr.write(`dev-mesh-mcp: ${line}\n`);
}

function isReadOnly(argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  return argv.includes("--read-only") || env.DEV_MESH_MCP_READONLY === "1";
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    log("usage: dev-mesh-mcp [--read-only]   (also DEV_MESH_MCP_READONLY=1, DEV_MESH_HOME=<dir>)");
    return 0;
  }
  const home = resolveHome(process.env);
  const loaded = loadCredentials(home);
  if (!loaded.ok) {
    log(loaded.message);
    return 1;
  }
  const { credentials } = loaded;
  const readOnly = isReadOnly(argv, process.env);
  const server = createServer({
    credentials,
    plane: new McpControlPlane(connectConvexHttp(credentials.convexUrl)),
    loadPolicy: () => loadPolicy(home),
    readOnly,
  });
  await server.connect(new StdioServerTransport());
  const policy = loadPolicy(home);
  const enabled = (flag: "allowInboxSend" | "allowRunAction"): string =>
    !readOnly && policy.status === "loaded" && !policy.policy.readOnly && policy.policy[flag]
      ? "enabled by the user's policy"
      : "disabled";
  log(
    `ready as "${credentials.role}" device${readOnly ? " (read-only)" : ""}; mesh_inbox_send is ${enabled("allowInboxSend")}; mesh_run_action is ${
      credentials.role === "owner" ? enabled("allowRunAction") : "disabled"
    }.`,
  );
  return new Promise<number>((resolve) => {
    process.stdin.on("close", () => resolve(0));
  });
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    log(`fatal: ${error instanceof Error ? error.name : "error"}`);
    process.exit(1);
  },
);
