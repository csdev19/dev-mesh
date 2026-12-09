import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listInboxItems } from "@dev-mesh/application";
import { LocalCredentialsSchema } from "@dev-mesh/domain/schemas";
import { startPresence } from "../src/daemon/presence";
import { ConvexControlPlane } from "../src/transport/convexControlPlane";
import {
  TestDevice,
  backendClient,
  newBackend,
  pairDevices,
  type Backend,
} from "./support/harness";

const URL = "https://mesh.example.convex.cloud";
const SECRET = `OPENAI_API_KEY=sk-${"proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD"}`;
const PLAIN = "deploy the staging branch before lunch";

let t: Backend;
let a: TestDevice;
let b: TestDevice;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  t = newBackend();
  a = new TestDevice("goodspeed", t);
  b = new TestDevice("pixel-laptop", t);
  expect(await a.run("init", "--convex", URL, "--name", "goodspeed")).toBe(0);
  await pairDevices(a, b, URL, "runner");
  a.stdout.length = 0;
  b.stdout.length = 0;
});

afterEach(() => {
  a.dispose();
  b.dispose();
  vi.useRealTimers();
});

async function inboxRows() {
  return t.run(async (ctx) => ctx.db.query("inboxItems").collect());
}

async function dumpAll(): Promise<string> {
  return JSON.stringify(
    await t.run(async (ctx) => ({
      workspaces: await ctx.db.query("workspaces").collect(),
      devices: await ctx.db.query("devices").collect(),
      inboxItems: await ctx.db.query("inboxItems").collect(),
    })),
  );
}

describe("dev-mesh clip -> dev-mesh inbox", () => {
  it("sends piped text from device A and shows it decrypted on device B, with no plaintext at rest", async () => {
    a.git = { repo: "csdev19/dev-mesh", branch: "feat/02-presence-inbox" };
    a.stdinText = `${PLAIN}\n`;
    expect(await a.run("clip")).toBe(0);
    expect(a.output).toContain("Sent a note to the Mesh Inbox");

    expect(await b.run("inbox")).toBe(0);
    const out = b.stdout.join("\n");
    expect(out).toContain(PLAIN);
    expect(out).toContain("csdev19/dev-mesh@feat/02-presence-inbox");
    expect(out).toContain("from goodspeed");
    expect(out).toContain("note");

    // The control plane holds ciphertext and `kind` only.
    const dump = await dumpAll();
    for (const plaintext of [PLAIN, "csdev19/dev-mesh", "feat/02-presence-inbox", 'goodspeed"}']) {
      expect(dump).not.toContain(plaintext);
    }
    const [row] = await inboxRows();
    expect(row?.kind).toBe("note");
    expect(row?.sourceDeviceId).toBeDefined();
  });

  it("reads the clipboard when nothing is piped, and --tag names the project inside the ciphertext", async () => {
    a.clipboard.text = "bun run verify";
    a.git = { repo: "csdev19/other", branch: "main" };
    expect(await a.run("clip", "--tag", "dev-mesh")).toBe(0);
    expect(a.output).toContain("Sent a command");
    expect(await b.run("inbox")).toBe(0);
    expect(b.output).toContain("bun run verify");
    expect(b.output).toContain("dev-mesh@main");
    expect(b.output).not.toContain("csdev19/other");
    expect(await dumpAll()).not.toContain("dev-mesh@");
    const [row] = await inboxRows();
    expect(row?.projectTag).toBeUndefined();
  });

  it("fails cleanly when the clipboard cannot be read or is empty, and when --ttl is invalid", async () => {
    a.clipboard.readError = "No clipboard tool is available to read the clipboard";
    expect(await a.run("clip")).toBe(1);
    expect(a.stderr.join("\n")).toContain("No clipboard tool");

    a.clipboard.readError = null;
    a.clipboard.text = "  \n";
    expect(await a.run("clip")).toBe(2);
    expect(a.stderr.join("\n")).toContain("Nothing to send");

    a.clipboard.text = "x";
    expect(await a.run("clip", "--ttl", "soon")).toBe(2);
    expect(await a.run("clip", "--ttl", "45d")).toBe(2);
    expect(await inboxRows()).toHaveLength(0);
  });

  it("classifies a localhost URL with its port, and keeps the source host inside the ciphertext", async () => {
    a.stdinText = "http://localhost:5173/checkout";
    expect(await a.run("clip")).toBe(0);
    expect(a.output).toContain("Sent a localhost_url (port 5173)");
    const [row] = await inboxRows();
    expect(row?.kind).toBe("localhost_url");
    expect(await dumpAll()).not.toContain("5173");

    // B decrypts the payload and finds the source host.
    const creds = LocalCredentialsSchema.parse(b.credentials());
    const plane = new ConvexControlPlane(backendClient(t));
    const listed = await listInboxItems({ inbox: plane }, { credentials: creds });
    const item = listed.data?.items[0];
    expect(item?.readable).toBe(true);
    if (item?.readable) {
      expect(item.payload.text).toBe("http://localhost:5173/checkout");
      expect(item.payload.sourceHost).toBe("goodspeed");
    }
  });

  describe("secrets", () => {
    beforeEach(() => {
      a.stdinText = SECRET;
    });

    it("blocks an unconfirmed secret: declining sends nothing, and nothing leaks to the terminal", async () => {
      a.answer = async () => "n";
      expect(await a.run("clip")).toBe(1);
      expect(await inboxRows()).toHaveLength(0);
      expect(a.output).toContain("looks like a secret");
      expect(a.output).not.toContain("sk-proj");
      expect(a.output).not.toContain("OPENAI_API_KEY");
    });

    it("sends after an explicit yes, with a 2-minute expiry and no secret on any terminal or table", async () => {
      a.answer = async () => "y";
      const before = Date.now();
      expect(await a.run("clip")).toBe(0);
      const [row] = await inboxRows();
      expect(row?.expiresAt).toBe(before + 120_000);
      expect(a.output).toContain("Expires in 2m");
      expect(a.output).toContain("Secret kinds detected");

      expect(await b.run("inbox")).toBe(0);
      for (const output of [a.output, b.output, await dumpAll()]) {
        expect(output).not.toContain("sk-proj");
        expect(output).not.toContain("OPENAI_API_KEY");
      }
      expect(b.output).toContain("[hidden: looks like");

      // The item is still reachable on purpose: copy puts it on B's clipboard.
      expect(await b.run("inbox", "copy", "1")).toBe(0);
      expect(b.clipboard.writes).toEqual([SECRET]);
      expect(b.output).not.toContain("sk-proj");
    });

    it("--force skips the question but keeps the 2-minute default; --ttl overrides it", async () => {
      a.answer = async () => {
        throw new Error("--force must not ask");
      };
      const before = Date.now();
      expect(await a.run("clip", "--force")).toBe(0);
      expect(await a.run("clip", "--force", "--ttl", "10m")).toBe(0);
      const rows = (await inboxRows()).sort((x, y) => (x.expiresAt ?? 0) - (y.expiresAt ?? 0));
      expect(rows.map((row) => row.expiresAt)).toEqual([before + 120_000, before + 600_000]);
    });

    it("is unaffected for ordinary text: no question, 7-day default", async () => {
      a.stdinText = PLAIN;
      a.answer = async () => {
        throw new Error("plain text must not ask");
      };
      const before = Date.now();
      expect(await a.run("clip")).toBe(0);
      expect((await inboxRows())[0]?.expiresAt).toBe(before + 7 * 86_400_000);
    });
  });

  it("flags an item under a rotated key as unreadable instead of crashing, and still shows newer ones", async () => {
    a.stdinText = "sent before the rotation";
    expect(await a.run("clip")).toBe(0);

    expect(await a.run("rotate-key")).toBe(0);
    expect(await b.run("sync-key")).toBe(0);
    a.stdinText = "sent after the rotation";
    expect(await a.run("clip")).toBe(0);

    for (const device of [a, b]) {
      device.stdout.length = 0;
      expect(await device.run("inbox")).toBe(0);
      const out = device.stdout.join("\n");
      expect(out).toContain("sent after the rotation");
      expect(out).toContain("[unreadable: encrypted under key version 1");
      expect(out).not.toContain("sent before the rotation");
    }
    expect(await b.run("inbox", "copy", "2")).toBe(1);
    expect(b.stderr.join("\n")).toContain("unreadable");
  });

  it("copies by id, refuses an ambiguous prefix, prints with --stdout, pins and deletes", async () => {
    a.stdinText = "first";
    expect(await a.run("clip")).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    a.stdinText = "second";
    expect(await a.run("clip")).toBe(0);
    const rows = await inboxRows();
    const first = rows.find((row) => row.createdAt === Math.min(...rows.map((r) => r.createdAt)));
    expect(first).toBeDefined();

    // Newest first: #1 is "second".
    expect(await b.run("inbox", "copy", "1")).toBe(0);
    expect(b.clipboard.writes.at(-1)).toBe("second");
    const id = (first?._id ?? "") as string;
    expect(await b.run("inbox", "copy", id, "--stdout")).toBe(0);
    // Test ids share a long prefix; a prefix that matches both items is refused.
    expect(await b.run("inbox", "copy", id.slice(0, 8))).toBe(1);
    expect(b.stderr.join("\n")).toContain("matches several items");
    expect(b.stdout).toContain("first");

    expect(await b.run("inbox", "copy", "9")).toBe(1);
    expect(await b.run("inbox", "bogus")).toBe(2);

    // Runner B did not send these: only the owner or the sender may pin or delete.
    expect(await b.run("inbox", "pin", "1")).toBe(1);
    expect(b.stderr.join("\n")).toContain("UNAUTHORIZED");
    expect(await a.run("inbox", "pin", "1")).toBe(0);
    expect(await a.run("inbox", "rm", "2")).toBe(0);
    expect(await inboxRows()).toHaveLength(1);
  });

  it("lets a runner send, and reports an empty inbox", async () => {
    expect(await b.run("inbox")).toBe(0);
    expect(b.output).toContain("The inbox is empty");
    b.stdinText = "from the runner";
    expect(await b.run("clip")).toBe(0);
    expect(await a.run("inbox")).toBe(0);
    expect(a.output).toContain("from the runner");
    expect(a.output).toContain("from pixel-laptop");
  });

  it("strips terminal control sequences from remote text", async () => {
    a.stdinText = "\u001b]0;pwned\u0007 harmless\u001b[2J";
    expect(await a.run("clip")).toBe(0);
    expect(await b.run("inbox")).toBe(0);
    expect(b.output).not.toContain("\u001b");
    expect(b.output).toContain("harmless");
  });
});

describe("presence and status", () => {
  it("shows a device online while startPresence runs and offline after stop, with telemetry", async () => {
    const creds = LocalCredentialsSchema.parse(b.credentials());
    const plane = new ConvexControlPlane(backendClient(t));
    const presence = startPresence({
      plane,
      credentials: creds,
      collector: { collect: async (activeRuns = 0) => ({ cpuPct: 10, memPct: 20, activeRuns }) },
      firstTelemetryDelayMs: 0,
    });
    await vi.advanceTimersByTimeAsync(50);

    expect(await a.run("status")).toBe(0);
    const online = a.stdout.join("\n");
    expect(online).toMatch(/pixel-laptop\s+runner\s+online\s+cpu 10% mem 20%/);
    expect(online).toMatch(/goodspeed\s+owner\s+offline\s+no telemetry/);

    await presence.stop();
    await t.finishInProgressScheduledFunctions();
    a.stdout.length = 0;
    expect(await a.run("status")).toBe(0);
    expect(a.stdout.join("\n")).toMatch(/pixel-laptop\s+runner\s+offline/);
  });
});
