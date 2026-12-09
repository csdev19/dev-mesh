import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "@dev-mesh/crypto";
import { ConvexControlPlane } from "../src/transport/convexControlPlane";
import { TestDevice, backendClient, newBackend, waitFor, type Backend } from "./support/harness";

const URL = "https://mesh.example.convex.cloud";

let t: Backend;
let owner: TestDevice;
let laptop: TestDevice;

beforeEach(() => {
  // Fake only what the backend schedules with; real setImmediate keeps the pollers moving.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  t = newBackend();
  owner = new TestDevice("owner-box", t);
  laptop = new TestDevice("laptop", t);
});

afterEach(() => {
  owner.dispose();
  laptop.dispose();
  vi.useRealTimers();
});

async function dumpTables(): Promise<string> {
  const tables = await t.run(async (ctx) => ({
    workspaces: await ctx.db.query("workspaces").collect(),
    devices: await ctx.db.query("devices").collect(),
    pairingSessions: await ctx.db.query("pairingSessions").collect(),
  }));
  return JSON.stringify(tables);
}

/** Runs `pair` on the owner and `join` on the laptop; the owner confirms the SAS only if both screens agree. */
async function pairLaptop(role = "runner"): Promise<{ ownerCode: number; joinCode: number }> {
  owner.answer = async () => {
    await waitFor(() => laptop.shownDigits() !== null, "joiner digits");
    return owner.shownDigits() === laptop.shownDigits() ? "y" : "n";
  };
  const pairing = owner.run("pair", "--role", role);
  await waitFor(() => owner.shownCode() !== null, "pairing code");
  const joining = laptop.run("join", owner.shownCode() as string, "--convex", URL);
  const [ownerCode, joinCode] = await Promise.all([pairing, joining]);
  return { ownerCode, joinCode };
}

describe("dev-mesh against the real convex-api backend", () => {
  it("runs init -> pair -> join -> SAS -> approve -> devices -> rotate-key -> revoke", async () => {
    const dumps: string[] = [];
    const secrets = new Set<string>();
    const remember = (device: TestDevice) => {
      const c = device.credentials();
      for (const field of ["deviceToken", "workspaceKey", "signPrivateKey", "exchangePrivateKey"]) {
        secrets.add(c[field] as string);
      }
      return c;
    };

    // init
    expect(await owner.run("init", "--convex", URL, "--name", "owner-box")).toBe(0);
    const ownerV1 = remember(owner);
    expect(owner.mode(owner.credentialsPath)).toBe(0o600);
    expect(ownerV1.role).toBe("owner");
    expect(ownerV1.keyVersion).toBe(1);
    dumps.push(await dumpTables());

    // pair + join + SAS + approve
    const paired = await pairLaptop("runner");
    expect(paired).toEqual({ ownerCode: 0, joinCode: 0 });
    expect(owner.shownDigits()).toMatch(/^\d{4}$/);
    expect(owner.shownDigits()).toBe(laptop.shownDigits());
    expect(owner.output).toContain("Approved");
    // The QR link is shown on the owner's screen.
    expect(owner.output).toContain("devmesh://join?");

    const laptopV1 = remember(laptop);
    expect(laptop.mode(laptop.credentialsPath)).toBe(0o600);
    expect(laptopV1.role).toBe("runner");
    expect(laptopV1.workspaceKey).toBe(ownerV1.workspaceKey);
    expect(laptopV1.workspaceId).toBe(ownerV1.workspaceId);
    expect(laptopV1.deviceToken).not.toBe(ownerV1.deviceToken);
    dumps.push(await dumpTables());

    // The sealed bundle is purged 60s after the joiner's ack.
    await vi.advanceTimersByTimeAsync(61_000);
    await t.finishInProgressScheduledFunctions();
    const afterPurge = await dumpTables();
    dumps.push(afterPurge);
    expect(afterPurge).not.toContain("encryptedWorkspaceKey");

    // devices
    expect(await owner.run("devices")).toBe(0);
    expect(owner.output).toContain("owner-box");
    expect(owner.output).toContain("laptop");
    expect(owner.output).toContain("runner");
    expect(owner.mode(`${owner.home}/.dev-mesh/trust-cache.json`)).toBe(0o600);
    expect(await laptop.run("devices")).toBe(0);

    // rotate-key
    expect(await owner.run("rotate-key")).toBe(0);
    const ownerV2 = remember(owner);
    expect(ownerV2.keyVersion).toBe(2);
    expect(ownerV2.workspaceKey).not.toBe(ownerV1.workspaceKey);
    dumps.push(await dumpTables());

    // The laptop still has v1 until it syncs; `devices` tells it to.
    expect(await laptop.run("devices")).toBe(0);
    expect(laptop.output).toContain("dev-mesh sync-key");
    expect(await laptop.run("sync-key")).toBe(0);
    const laptopV2 = remember(laptop);
    expect(laptopV2.keyVersion).toBe(2);
    expect(laptopV2.workspaceKey).toBe(ownerV2.workspaceKey);
    expect(laptop.mode(laptop.credentialsPath)).toBe(0o600);
    expect(await laptop.run("sync-key")).toBe(0);
    expect(laptop.output).toContain("Already up to date");
    dumps.push(await dumpTables());

    // revoke
    const oldToken = laptopV2.deviceToken as string;
    expect(await owner.run("revoke", laptopV2.deviceId as string)).toBe(0);
    expect(await laptop.run("devices")).toBe(1);
    expect(laptop.stderr.join("\n")).toContain("DEVICE_REVOKED");
    expect(await laptop.run("sync-key")).toBe(1);

    // The revoked token is rejected by the control plane itself, not just by the CLI.
    const plane = new ConvexControlPlane(backendClient(t));
    const stale = await plane.listDevices({
      workspaceId: laptopV2.workspaceId as string,
      tokenHash: await hashToken(oldToken),
    });
    expect(stale.data).toBeNull();
    expect(stale.error?.code).toBe("DEVICE_REVOKED");

    // Rotation after the revocation seals to nobody else; the revoked device keeps only v2.
    expect(await owner.run("rotate-key")).toBe(0);
    const ownerV3 = remember(owner);
    expect(ownerV3.keyVersion).toBe(3);
    expect(laptop.credentials().workspaceKey).toBe(ownerV2.workspaceKey);
    expect(ownerV3.workspaceKey).not.toBe(ownerV2.workspaceKey);
    dumps.push(await dumpTables());

    // The owner's device list shows the revoked device.
    expect(await owner.run("devices")).toBe(0);
    expect(owner.output).toContain("revoked");

    // No plaintext secret ever reached Convex or a terminal.
    const everything = [...dumps, owner.output, laptop.output].join("\n");
    expect(secrets.size).toBeGreaterThanOrEqual(8);
    for (const secret of secrets) {
      expect(everything).not.toContain(secret);
    }
  });

  it("rejects the approval when the human says the digits differ, and the joiner is refused", async () => {
    expect(await owner.run("init", "--convex", URL)).toBe(0);
    owner.answer = async () => "n";
    const pairing = owner.run("pair");
    await waitFor(() => owner.shownCode() !== null, "pairing code");
    const joining = laptop.run("join", owner.shownCode() as string, "--convex", URL);
    const [ownerCode, joinCode] = await Promise.all([pairing, joining]);
    expect(ownerCode).toBe(1);
    expect(joinCode).toBe(1);
    expect(laptop.stderr.join("\n")).toContain("PAIRING_CLOSED");
    expect(existsSync(laptop.credentialsPath)).toBe(false);
  });

  it("pins both sides at pairing, and rotation refuses a device whose pin is missing or whose keys changed", async () => {
    expect(await owner.run("init", "--convex", URL)).toBe(0);
    expect(await pairLaptop("runner")).toEqual({ ownerCode: 0, joinCode: 0 });
    const ownerTrust = join(owner.home, ".dev-mesh", "trust-cache.json");
    expect(existsSync(ownerTrust)).toBe(true);
    expect(owner.mode(ownerTrust)).toBe(0o600);
    expect(existsSync(join(laptop.home, ".dev-mesh", "trust-cache.json"))).toBe(true);

    // Verified: the table says active and a rotation succeeds.
    expect(await owner.run("devices")).toBe(0);
    expect(owner.output).not.toContain("unverified");

    // The backend swaps the laptop's exchange key: the pin no longer matches.
    const swapped = "A".repeat(43);
    await t.run(async (ctx) => {
      const rows = await ctx.db.query("devices").collect();
      const row = rows.find((r) => r.name === "laptop");
      if (!row) throw new Error("laptop row missing");
      await ctx.db.patch(row._id, { exchangePublicKey: swapped });
    });
    expect(await owner.run("devices")).toBe(0);
    expect(owner.output).toContain("KEYS CHANGED");
    expect(await owner.run("rotate-key")).toBe(1);
    expect(owner.stderr.join("\n")).toContain("different keys");
    expect(owner.credentials().keyVersion).toBe(1);

    // Revoking the suspicious device first removes it from the recipients: --rotate then works.
    const laptopId = laptop.credentials().deviceId as string;
    expect(await owner.run("revoke", laptopId, "--rotate")).toBe(0);
    expect(owner.credentials().keyVersion).toBe(2);
  });

  it("refuses to rotate while an active device was never verified on this machine", async () => {
    expect(await owner.run("init", "--convex", URL)).toBe(0);
    expect(await pairLaptop("runner")).toEqual({ ownerCode: 0, joinCode: 0 });
    rmSync(join(owner.home, ".dev-mesh", "trust-cache.json"));
    expect(await owner.run("devices")).toBe(0);
    expect(owner.output).toContain("unverified");
    expect(await owner.run("rotate-key")).toBe(1);
    expect(owner.stderr.join("\n")).toContain("never verified");
    expect(owner.credentials().keyVersion).toBe(1);
  });

  it("refuses a second join when credentials exist, and a non-owner cannot pair", async () => {
    expect(await owner.run("init", "--convex", URL)).toBe(0);
    expect(await pairLaptop("runner")).toEqual({ ownerCode: 0, joinCode: 0 });
    expect(await laptop.run("join", "AAAA-BBBB", "--convex", URL)).toBe(2);
    expect(laptop.stderr.join("\n")).toContain("--force");
    expect(await laptop.run("pair")).toBe(1);
    expect(laptop.stderr.join("\n")).toContain("UNAUTHORIZED");
  });

  it("does not leak pairing codes: a wrong code is PAIRING_CLOSED", async () => {
    expect(await owner.run("init", "--convex", URL)).toBe(0);
    owner.answer = async () => "n";
    const pairing = owner.run("pair");
    await waitFor(() => owner.shownCode() !== null, "pairing code");
    expect(await laptop.run("join", "ZZZZ-ZZZZ", "--convex", URL)).toBe(1);
    expect(laptop.stderr.join("\n")).toContain("PAIRING_CLOSED");
    // Let the owner's waiting `pair` end.
    const joining = laptop.run("join", owner.shownCode() as string, "--convex", URL);
    await Promise.all([pairing, joining]);
  });
});
