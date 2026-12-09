import { describe, expect, it } from "vitest";
import { describeParams } from "../src/runner/actionRunner";

describe("describeParams", () => {
  it("prints ordinary values as JSON strings", () => {
    expect(describeParams({ branch: "main" })).toBe('branch="main"');
    expect(describeParams({})).toBe("(no params)");
  });

  it("never prints a value under a secret-looking name", () => {
    const line = describeParams({ api_token: "plain", Password: "hunter2", note: "ok" });
    expect(line).not.toContain("plain");
    expect(line).not.toContain("hunter2");
    expect(line).toContain('note="ok"');
  });

  it("never prints a value that looks like a credential, or an oversized one", () => {
    const key = `sk-${"proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD"}`;
    const line = describeParams({ target: key, blob: "x".repeat(200) });
    expect(line).not.toContain(key);
    expect(line).not.toContain("xxxxxxxx");
    expect(line.match(/\[redacted\]/g)).toHaveLength(2);
  });
});
