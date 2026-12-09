/**
 * Run with `bun`, not vitest: real tmux + Bun's native PTY + Bun.serve + a
 * WebSocket client, over an isolated tmux socket. Prints `SMOKE-OK` on success.
 */
import { createNonceCache, encodeRelayEnvelope, decodeRelayEnvelope } from "@dev-mesh/application";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AttachHost } from "../../src/dataPlane/attachHost";
import { createBunPtyFactory } from "../../src/dataPlane/pty";
import { startBridgeServer } from "../../src/dataPlane/tmuxBridge";
import { discoverTmuxSessions } from "../../src/dataPlane/tmuxDiscovery";
import { runCommand } from "../../src/platform/process";
import {
  BrowserClient,
  RUNNER_ID,
  WORKSPACE_ID,
  makeWorld,
  openPolicy,
} from "../support/dataPlane";

const tmuxDir = mkdtempSync(join(tmpdir(), "dev-mesh-smoke-"));
process.env.TMUX_TMPDIR = tmuxDir;
const fail = (message: string): never => {
  throw new Error(message);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tmux = (...args: string[]) => runCommand("tmux", args, { timeoutMs: 5_000 });

async function main(): Promise<void> {
  const created = await tmux("new-session", "-d", "-s", "dev-smoke", "-x", "80", "-y", "24", "sh");
  if (!created.ok) fail("could not start tmux");

  const found = await discoverTmuxSessions({ run: runCommand });
  if (!found.ok || found.sessions[0]?.name !== "dev-smoke")
    fail("discovery did not see the session");

  const world = await makeWorld();
  const host = new AttachHost({
    identity: {
      workspaceId: WORKSPACE_ID,
      deviceId: RUNNER_ID,
      signPrivateKey: world.runner.privateKey,
      signPublicKey: world.runner.publicKey,
      workspaceKey: world.workspaceKey,
    },
    ownerKeys: () => world.owners,
    nonces: createNonceCache(),
    policy: () => openPolicy(),
    now: () => Date.now(),
    ptyFactory: createBunPtyFactory(),
    sessionExists: async (name) => {
      const result = await discoverTmuxSessions({ run: runCommand });
      return result.ok && result.sessions.some((s) => s.name === name);
    },
    env: { ...process.env },
    log: { info: () => undefined, warn: () => undefined },
  });
  const server = startBridgeServer(host, { port: 0 });
  const base = `ws://127.0.0.1:${String(server.port)}/mesh-pty`;

  const open = (query: string) =>
    new Promise<{ ws: WebSocket; inbox: Uint8Array[]; closed: Promise<number> }>(
      (resolve, reject) => {
        const ws = new WebSocket(`${base}${query}`);
        ws.binaryType = "arraybuffer";
        const inbox: Uint8Array[] = [];
        const closed = new Promise<number>((done) =>
          ws.addEventListener("close", (e) => done(e.code)),
        );
        ws.addEventListener("message", (event) => {
          const envelope = decodeRelayEnvelope(new Uint8Array(event.data as ArrayBuffer));
          if (envelope.ok && envelope.sender === "runner") inbox.push(envelope.payload);
        });
        ws.addEventListener("open", () => resolve({ ws, inbox, closed }));
        ws.addEventListener("error", () => reject(new Error("socket error")));
      },
    );

  // 1. No session in the URL: refused straight away.
  const nameless = await open("");
  if ((await nameless.closed) !== 4401) fail("a nameless connection was not refused with 4401");

  // 2. Text frames and garbage never get anywhere.
  const rude = await open("?session=dev-smoke");
  rude.ws.send("hello");
  if ((await rude.closed) !== 4401) fail("a text frame was not refused with 4401");
  const garbage = await open("?session=dev-smoke");
  garbage.ws.send(encodeRelayEnvelope("browser", new Uint8Array([1, 2, 3])));
  if ((await garbage.closed) !== 4401) fail("garbage was not refused with 4401");

  // 3. The real thing.
  const conn = await open("?session=dev-smoke");
  const roomId = await host.roomId("dev-smoke");
  const browser = await BrowserClient.create(
    world,
    roomId,
    {
      send: (payload) => conn.ws.send(encodeRelayEnvelope("browser", payload)),
      received: () => conn.inbox,
    },
    { ticketOptions: { sessionName: "dev-smoke", nowMs: Date.now() } },
  );
  await browser.handshake();
  await browser.open(100, 30);
  await browser.waitForFrame("open");
  await browser.send({
    type: "data",
    payload: new TextEncoder().encode("echo SMOKE-$((20+22))\r"),
  });
  let text = "";
  for (
    let i = 0;
    i < 100 && !/SMOKE-42/.test(text.replace(/echo SMOKE-\$\(\(20\+22\)\)/g, ""));
    i += 1
  ) {
    await sleep(50);
    text = await browser.dataText();
  }
  if (!/SMOKE-42/.test(text))
    fail(`no command output through the PTY: ${JSON.stringify(text.slice(-200))}`);
  const size = await tmux(
    "list-clients",
    "-t",
    "=dev-smoke",
    "-F",
    "#{client_width}x#{client_height}",
  );
  if (!size.ok || !size.stdout.includes("100x30"))
    fail(`PTY size not applied: ${size.ok ? size.stdout : "?"}`);

  // 4. Detach: the tmux client goes away, the session lives on.
  await browser.send({ type: "close" });
  if ((await conn.closed) !== 1000) fail("detach did not close with 1000");
  await sleep(300);
  const alive = await tmux("has-session", "-t", "=dev-smoke");
  if (!alive.ok) fail("detaching killed the tmux session");
  const clients = await tmux("list-clients", "-t", "=dev-smoke");
  if (!clients.ok || clients.stdout.trim() !== "") fail("the tmux client is still attached");

  server.stop();
  console.log("SMOKE-OK");
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await tmux("kill-server");
    rmSync(tmuxDir, { recursive: true, force: true });
    process.exit(process.exitCode ?? 0);
  });
