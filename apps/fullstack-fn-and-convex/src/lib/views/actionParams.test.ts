import { resolveActionArgv } from "@dev-mesh/application";
import type { ActionParam } from "@dev-mesh/domain/schemas";
import { describe, expect, it } from "vitest";
import { describeParam, evaluateParamForm, initialParamValues } from "./actionParams";

const suite: ActionParam = { name: "suite", pattern: "[A-Za-z0-9_./-]+", required: true };
const verbose: ActionParam = {
  name: "verbose",
  pattern: "yes|no",
  required: false,
  defaultValue: "no",
};
const dashed: ActionParam = {
  name: "flag",
  pattern: "-[a-z]+",
  required: true,
  allowLeadingDash: true,
};
const short: ActionParam = { name: "code", pattern: "[0-9]+", required: true, maxLength: 4 };

describe("describeParam", () => {
  it("shows the allowed pattern, the length cap and the optional default", () => {
    expect(describeParam(suite).hint).toContain("^(?:[A-Za-z0-9_./-]+)$");
    expect(describeParam(short).hint).toContain("max 4 characters");
    expect(describeParam(verbose).hint).toContain('defaults to "no"');
    expect(describeParam(suite).hint).toContain("must not start with -");
    expect(describeParam(dashed).hint).not.toContain("must not start with -");
  });
});

describe("initialParamValues", () => {
  it("starts from each declared default and otherwise empty", () => {
    expect(initialParamValues([suite, verbose])).toEqual({ suite: "", verbose: "no" });
  });
});

describe("evaluateParamForm", () => {
  it("accepts matching values and signs only what was filled in", () => {
    const state = evaluateParamForm([suite, verbose], { suite: "packages/domain", verbose: "" });
    expect(state).toEqual({ errors: {}, params: { suite: "packages/domain" }, valid: true });
  });

  it("asks for a required value", () => {
    const state = evaluateParamForm([suite], { suite: "" });
    expect(state.valid).toBe(false);
    expect(state.errors.suite).toBe("Required.");
  });

  it.each([
    ["shell separator", "; touch /tmp/pwned"],
    ["command substitution", "$(whoami)"],
    ["backticks", "`id`"],
    ["pipe", "a | b"],
    ["newline", "ok\ntouch /tmp/pwned"],
    ["carriage return", "ok\rbad"],
    ["null byte", "ok\0bad"],
    ["leading dash", "--help"],
    ["space", "two words"],
    ["unicode line separator", "ok bad"],
  ])("rejects an injection attempt: %s", (_label, value) => {
    const state = evaluateParamForm([suite], { suite: value });
    expect(state.valid).toBe(false);
    expect(state.errors.suite).toBeDefined();
    expect(state.params).toEqual({});
  });

  it("allows a leading dash only when the parameter declares it", () => {
    expect(evaluateParamForm([dashed], { flag: "-v" }).valid).toBe(true);
    expect(evaluateParamForm([suite], { suite: "-v" }).valid).toBe(false);
  });

  it("enforces maxLength before the pattern", () => {
    expect(evaluateParamForm([short], { code: "1234" }).valid).toBe(true);
    const long = evaluateParamForm([short], { code: "12345" });
    expect(long.errors.code).toContain("longer than 4");
  });

  it("anchors the pattern: a partial match is not enough", () => {
    expect(evaluateParamForm([verbose], { verbose: "yes please" }).valid).toBe(false);
    expect(evaluateParamForm([verbose], { verbose: "xyes" }).valid).toBe(false);
  });

  it("never trims or rewrites a value", () => {
    const state = evaluateParamForm([suite], { suite: " a" });
    expect(state.valid).toBe(false);
  });
});

describe("parity with the runner", () => {
  const def = {
    executable: "bun",
    argsTemplate: ["test", "{{suite}}", "{{verbose}}"],
    paramsSchema: [suite, verbose],
    cwd: "/home/dev/work",
    timeoutMs: 60_000,
  };
  const attempts = [
    "packages/domain",
    "ok",
    "",
    "; touch /tmp/pwned",
    "a\nb",
    "--flag",
    "-x",
    "a b",
    "x".repeat(2000),
    "ünï",
    "trailing ",
  ];

  it.each(attempts)("the form and resolveActionArgv agree for %j", (value) => {
    const form = evaluateParamForm(def.paramsSchema, { suite: value, verbose: "" });
    const runner = resolveActionArgv(def, form.valid ? form.params : { suite: value });
    expect(runner.error === null).toBe(form.valid);
  });
});
