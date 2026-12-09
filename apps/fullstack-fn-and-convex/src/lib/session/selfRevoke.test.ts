import { describe, expect, it, vi } from "vitest";
import { selfRevokeBestEffort } from "./selfRevoke";

const auth = { workspaceId: "ws_1", tokenHash: "a".repeat(64) };
const MeshErr = { code: "CONFLICT", message: "The last active owner cannot be revoked." } as never;

describe("selfRevokeBestEffort", () => {
  it("revokes this device by its own id", async () => {
    const revokeDevice = vi.fn(async () => ({ data: undefined, error: null }));
    expect(await selfRevokeBestEffort({ revokeDevice }, auth, "dev_1")).toBe("revoked");
    expect(revokeDevice).toHaveBeenCalledWith(auth, "dev_1");
  });

  it("reports a refusal without throwing", async () => {
    const revokeDevice = vi.fn(async () => ({ data: null, error: MeshErr }));
    expect(await selfRevokeBestEffort({ revokeDevice }, auth, "dev_1")).toBe("refused");
  });

  it("swallows a thrown failure", async () => {
    const revokeDevice = vi.fn(async () => {
      throw new Error("offline");
    });
    expect(await selfRevokeBestEffort({ revokeDevice }, auth, "dev_1")).toBe("failed");
  });

  it("never waits longer than the timeout for a hung request", async () => {
    const revokeDevice = vi.fn(() => new Promise<never>(() => undefined));
    const started = Date.now();
    expect(await selfRevokeBestEffort({ revokeDevice }, auth, "dev_1", 30)).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
