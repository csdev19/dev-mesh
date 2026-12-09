import { describe, expect, it } from "vitest";
import { isProcessAlive, processStamp } from "../src/dataPlane/exposeState";

const linux = process.platform === "linux";

describe("isProcessAlive and pid reuse", () => {
  it("is false for pid 0 and for a pid that does not exist", () => {
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(2_000_000_000)).toBe(false);
  });

  it("without a stamp it only probes the pid (the old behaviour)", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it.runIf(linux)("treats a live pid with a different start time as a reused pid", () => {
    const stamp = processStamp(process.pid);
    expect(stamp).toMatch(/^\d+$/);
    expect(processStamp(process.pid)).toBe(stamp);
    expect(isProcessAlive(process.pid, stamp as string)).toBe(true);
    expect(isProcessAlive(process.pid, "1")).toBe(false);
    // Another process has another start time.
    expect(isProcessAlive(1, stamp as string)).toBe(false);
  });

  it("falls back to the pid alone where no stamp can be read", () => {
    // pid 2_000_000_000 has no /proc entry and no process: no stamp, not alive.
    expect(processStamp(2_000_000_000)).toBeNull();
    expect(processStamp(-1)).toBeNull();
  });
});
