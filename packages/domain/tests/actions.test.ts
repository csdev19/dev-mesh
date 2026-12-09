import { describe, expect, it } from "vitest";
import {
  ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS,
  ACTION_OUTPUT_TAIL_MAX_BYTES,
  ActionDefinitionSchema,
  ActionParamSchema,
  ActionRecordSchema,
  ActionRunRequestSchema,
  ActionRunSchema,
  DEFAULT_HOST_POLICY,
  HostPolicySchema,
  compileParamPattern,
  isCwdAllowed,
  isPatternSafe,
  normalizeAbsolutePath,
  hasUnsafeTextChars,
  validateParamValue,
} from "../src/schemas";
import type { IActionPort, IRunStreamPort } from "../src/repositories";

const definition = {
  slug: "run-tests",
  label: "Run tests",
  executable: "bun",
  argsTemplate: ["test", "{{suite}}"],
  paramsSchema: [{ name: "suite", pattern: "[a-z]{1,16}", required: true }],
  cwd: "/home/dev/app",
  timeoutMs: 60_000,
};

describe("ActionDefinitionSchema", () => {
  it("parses a definition and defaults presets", () => {
    const parsed = ActionDefinitionSchema.parse(definition);
    expect(parsed.presets).toEqual([]);
  });

  it("validates presets against the declared parameters", () => {
    const ok = { ...definition, presets: [{ name: "unit", params: { suite: "unit" } }] };
    expect(ActionDefinitionSchema.safeParse(ok).success).toBe(true);
    for (const params of [{ suite: "NOT LOWER" }, { other: "x" }, { suite: "-x" }]) {
      const bad = { ...definition, presets: [{ name: "p", params }] };
      expect(ActionDefinitionSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("rejects timeouts outside 1 ms .. 1 h and bad slugs", () => {
    expect(ActionDefinitionSchema.safeParse({ ...definition, timeoutMs: 0 }).success).toBe(false);
    expect(ActionDefinitionSchema.safeParse({ ...definition, timeoutMs: 3_600_001 }).success).toBe(
      false,
    );
    expect(ActionDefinitionSchema.safeParse({ ...definition, slug: "Run Tests" }).success).toBe(
      false,
    );
  });

  it("keeps unsafe definitions out of an action record too", () => {
    const record = {
      ...definition,
      id: "a1",
      workspaceId: "w1",
      targetDeviceId: "d1",
      approvalStatus: "approved",
      versionHash: "a".repeat(64),
      proposedByDeviceId: "d2",
      updatedAt: 1,
    };
    expect(ActionRecordSchema.safeParse(record).success).toBe(true);
    expect(ActionRecordSchema.safeParse({ ...record, executable: "sh -c" }).success).toBe(false);
    expect(ActionRecordSchema.safeParse({ ...record, approvalStatus: "maybe" }).success).toBe(
      false,
    );
  });
});

describe("ActionParamSchema", () => {
  it("bounds name, pattern and maxLength", () => {
    expect(ActionParamSchema.safeParse({ name: "1x", pattern: "a", required: true }).success).toBe(
      false,
    );
    expect(
      ActionParamSchema.safeParse({ name: "x", pattern: "a".repeat(257), required: true }).success,
    ).toBe(false);
    expect(
      ActionParamSchema.safeParse({ name: "x", pattern: "a", required: true, maxLength: 5000 })
        .success,
    ).toBe(false);
  });
});

describe("parameter rules", () => {
  const param = { name: "p", pattern: "[a-z.-]+", required: true };

  it("applies the pattern as ^(?:pattern)$", () => {
    expect(compileParamPattern("a|b")?.test("a")).toBe(true);
    expect(compileParamPattern("a|b")?.test("ab")).toBe(false);
    expect(compileParamPattern("a)|(?:b")).toBeNull();
    expect(compileParamPattern("[")).toBeNull();
  });

  it("flags ReDoS-prone patterns but keeps simple groups", () => {
    for (const bad of ["(a+)+", "(a|b)*", "((a))+", "(?=a)b", "(a)\\1", "(a*)*x"]) {
      expect(isPatternSafe(bad), bad).toBe(false);
    }
    for (const good of ["[a-z]+", "(ab)+", "(?:ab){1,3}", "a|b", "[a-z]+\\.[a-z]+", "[(+*]+"]) {
      expect(isPatternSafe(good), good).toBe(true);
    }
  });

  it("caps unbounded quantifiers at two", () => {
    expect(isPatternSafe("[a-z]*[a-z]*[a-z]*[a-z]*!")).toBe(false);
    expect(isPatternSafe("[a-z]+\\.[a-z]+")).toBe(true);
    expect(isPatternSafe("a{1,}b{2,}c{3,}")).toBe(false);
    expect(isPatternSafe("a{1,5}b{2,6}c{3}d{4}")).toBe(true);
    expect(compileParamPattern("[a-z]*[a-z]*[a-z]*[a-z]*!")).toBeNull();
  });

  it("caps the value at 256 characters by default, before the regex runs", () => {
    const wide = { name: "p", pattern: "[a-z]+", required: true };
    expect(validateParamValue(wide, "a".repeat(256))).toBeNull();
    expect(validateParamValue(wide, "a".repeat(257))).toContain("longer than 256");
    expect(validateParamValue({ ...wide, maxLength: 600 }, "a".repeat(600))).toBeNull();
  });

  it("checks length before the pattern runs", () => {
    expect(validateParamValue({ ...param, maxLength: 4 }, "abcde")).toContain("longer");
    expect(validateParamValue(param, "a".repeat(5000))).toContain("longer");
  });

  it("refuses control characters and leading dashes", () => {
    expect(validateParamValue({ ...param, pattern: ".*" }, "a\nb")).toContain("control");
    expect(validateParamValue({ ...param, pattern: ".*" }, "a\0")).toContain("control");
    expect(validateParamValue(param, "-a")).toContain('"-"');
    expect(validateParamValue({ ...param, allowLeadingDash: true }, "-a")).toBeNull();
  });
});

describe("terminal and bidi injection in definitions", () => {
  const payloads = {
    csi: "\u001b[2J",
    osc52: "\u001b]52;c;ZXZpbA==\u0007",
    c1Csi: "\u009b2J",
    c1Osc: "\u009d52;c;ZXZpbA==\u009c",
    rlo: "gnp.\u202eexe",
    isolate: "a\u2066b\u2069",
    lineSep: "a\u2028b",
    paraSep: "a\u2029b",
  };

  it("hasUnsafeTextChars flags every payload and passes plain text", () => {
    for (const [name, value] of Object.entries(payloads)) {
      expect(hasUnsafeTextChars(value), name).toBe(true);
    }
    expect(hasUnsafeTextChars("Run tests (unit) - ok")).toBe(false);
  });

  it("rejects the payloads in every definition string", () => {
    for (const [name, bad] of Object.entries(payloads)) {
      const cases: Record<string, unknown> = {
        label: { ...definition, label: `x${bad}` },
        description: { ...definition, description: `x${bad}` },
        projectTag: { ...definition, projectTag: `x${bad}` },
        args: { ...definition, argsTemplate: ["test", `a${bad}`] },
        cwd: { ...definition, cwd: `/home/dev/${bad}` },
        executable: { ...definition, executable: `bun${bad}` },
        slug: { ...definition, slug: `run${bad}` },
        pattern: {
          ...definition,
          paramsSchema: [{ name: "suite", pattern: `[a-z]${bad}`, required: true }],
        },
        default: {
          ...definition,
          paramsSchema: [
            { name: "suite", pattern: ".{0,8}", required: false, defaultValue: `a${bad}` },
          ],
        },
        preset: { ...definition, presets: [{ name: `p${bad}`, params: {} }] },
      };
      for (const [field, candidate] of Object.entries(cases)) {
        expect(ActionDefinitionSchema.safeParse(candidate).success, `${field} ${name}`).toBe(false);
      }
    }
  });

  it("refuses the payloads as parameter values and paths", () => {
    const loose = { name: "p", pattern: ".{0,64}", required: true };
    for (const [name, bad] of Object.entries(payloads)) {
      expect(validateParamValue(loose, bad), name).toContain("control");
      expect(normalizeAbsolutePath(`/a/${bad}`), name).toBeNull();
    }
  });
});

describe("paths", () => {
  it("normalises lexically and refuses traversal and relative paths", () => {
    expect(normalizeAbsolutePath("/a//b/./c/")).toBe("/a/b/c");
    expect(normalizeAbsolutePath("/")).toBe("/");
    expect(normalizeAbsolutePath("C:\\Users\\dev\\app")).toBe("C:/Users/dev/app");
    for (const bad of [
      "a/b",
      "./a",
      "~/a",
      "/a/../b",
      "/a/..",
      "",
      "/a\0b",
      "/a\nb",
      "/a\\b",
      "..",
      "file:///a",
    ]) {
      expect(normalizeAbsolutePath(bad), bad).toBeNull();
    }
  });

  it("matches whole segments only and ignores unusable or root prefixes", () => {
    expect(isCwdAllowed("/home/dev/app", ["/home/dev"])).toBe(true);
    expect(isCwdAllowed("/home/dev", ["/home/dev"])).toBe(true);
    expect(isCwdAllowed("/home/dev-evil/app", ["/home/dev"])).toBe(false);
    expect(isCwdAllowed("/home/dev/../root", ["/home/dev"])).toBe(false);
    expect(isCwdAllowed("/anything", ["/"])).toBe(false);
    expect(isCwdAllowed("/home/dev/app", ["relative", "/home/dev/"])).toBe(true);
    expect(isCwdAllowed("/home/dev/app", [])).toBe(false);
  });
});

describe("HostPolicySchema", () => {
  it("fails closed by default", () => {
    expect(HostPolicySchema.parse({})).toEqual(DEFAULT_HOST_POLICY);
    expect(DEFAULT_HOST_POLICY.trustOwners).toBe(false);
  });

  it("refuses root prefixes, relative prefixes and absurd concurrency", () => {
    expect(HostPolicySchema.safeParse({ allowedCwdPrefixes: ["/"] }).success).toBe(false);
    expect(HostPolicySchema.safeParse({ allowedCwdPrefixes: ["work"] }).success).toBe(false);
    expect(HostPolicySchema.safeParse({ allowedCwdPrefixes: ["/a/../b"] }).success).toBe(false);
    expect(HostPolicySchema.safeParse({ maxConcurrentRuns: 0 }).success).toBe(false);
    expect(HostPolicySchema.safeParse({ maxConcurrentRuns: 100 }).success).toBe(false);
    expect(
      HostPolicySchema.safeParse({
        trustOwners: true,
        maxConcurrentRuns: 4,
        allowedCwdPrefixes: ["/home/dev"],
      }).success,
    ).toBe(true);
  });
});

describe("runs", () => {
  const request = {
    runId: "r".repeat(22),
    workspaceId: "w1",
    actionId: "a1",
    actionVersionHash: "b".repeat(64),
    targetDeviceId: "d1",
    issuerDeviceId: "d2",
    params: { suite: "unit" },
    cwd: "/home/dev/app",
    issuedAt: 1,
    nonce: "n".repeat(22),
    expiresAt: 2,
    signature: "sig",
  };

  it("parses a request and refuses weak ids, nonces and param names", () => {
    expect(ActionRunRequestSchema.safeParse(request).success).toBe(true);
    expect(ActionRunRequestSchema.safeParse({ ...request, nonce: "short" }).success).toBe(false);
    expect(
      ActionRunRequestSchema.safeParse({ ...request, runId: "has space........." }).success,
    ).toBe(false);
    expect(
      ActionRunRequestSchema.safeParse({ ...request, params: { "bad name": "x" } }).success,
    ).toBe(false);
    expect(ActionRunRequestSchema.safeParse({ ...request, params: { suite: 1 } }).success).toBe(
      false,
    );
  });

  it("caps the output ciphertext at the 24 KB base64 budget", () => {
    const row = { ...request, id: "x", status: "succeeded" };
    expect(ACTION_OUTPUT_TAIL_MAX_BYTES).toBe(16 * 1024);
    expect(
      ActionRunSchema.safeParse({
        ...row,
        outputCiphertext: "A".repeat(ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS),
      }).success,
    ).toBe(true);
    expect(
      ActionRunSchema.safeParse({
        ...row,
        outputCiphertext: "A".repeat(ACTION_OUTPUT_CIPHERTEXT_MAX_BASE64_CHARS + 1),
      }).success,
    ).toBe(false);
  });
});

describe("ports", () => {
  it("exposes the action and run stream ports", () => {
    const methods: (keyof IActionPort)[] = [
      "upsertFromHost",
      "proposeRemoteEdit",
      "setApprovalStatus",
      "listActions",
      "removeAction",
      "triggerRun",
      "claimRun",
      "completeRun",
      "listRuns",
    ];
    const stream: (keyof IRunStreamPort)[] = ["subscribeQueuedRuns", "subscribeRecentRuns"];
    expect(methods.length + stream.length).toBe(11);
  });
});
