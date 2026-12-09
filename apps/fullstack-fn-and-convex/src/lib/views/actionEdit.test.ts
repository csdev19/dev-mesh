import { describe, expect, it } from "vitest";
import { makeAction } from "../../test/actionFixtures";
import {
  approvalCommandHint,
  buildEditedDefinition,
  draftFromAction,
  requiresHostApproval,
} from "./actionEdit";

describe("remote edit drafts", () => {
  it("round-trips an unchanged action without requiring approval", async () => {
    const action = await makeAction();
    const draft = draftFromAction(action);
    expect(draft.argsText).toBe("test\n{{suite}}");
    expect(draft.timeoutSeconds).toBe("120");
    const built = buildEditedDefinition(action, draft);
    expect(built.ok).toBe(true);
    if (built.ok) expect(requiresHostApproval(action, built.definition)).toBe(false);
  });

  it("flags executable, args, cwd and timeout edits as needing host approval", async () => {
    const action = await makeAction();
    const draft = draftFromAction(action);
    for (const change of [
      { executable: "npm" },
      { argsText: "run\ntest" },
      { cwd: "/home/dev/other" },
      { timeoutSeconds: "30" },
    ]) {
      const built = buildEditedDefinition(action, { ...draft, ...change });
      expect(built.ok).toBe(true);
      if (built.ok) expect(requiresHostApproval(action, built.definition)).toBe(true);
    }
  });

  it("does not require approval for a label or description change", async () => {
    const action = await makeAction();
    const built = buildEditedDefinition(action, {
      ...draftFromAction(action),
      label: "Renamed",
      description: "",
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.definition.label).toBe("Renamed");
      expect(built.definition.description).toBeUndefined();
      expect(requiresHostApproval(action, built.definition)).toBe(false);
    }
  });

  it("keeps parameters, presets, slug and project tag untouched", async () => {
    const action = await makeAction();
    const built = buildEditedDefinition(action, { ...draftFromAction(action), executable: "npm" });
    expect(built.ok && built.definition).toMatchObject({
      slug: action.slug,
      projectTag: action.projectTag,
      paramsSchema: action.paramsSchema,
      presets: action.presets,
    });
  });

  it.each([
    ["a shell string as executable", { executable: "bun run; rm -rf /" }],
    ["a flag as executable", { executable: "-rf" }],
    ["a relative cwd", { cwd: "work/dev" }],
    ["a parent directory in cwd", { cwd: "/home/dev/../root" }],
    ["an undeclared placeholder", { argsText: "test\n{{nope}}" }],
    ["a malformed placeholder", { argsText: "test\n{{suite" }],
    ["a non-numeric timeout", { timeoutSeconds: "soon" }],
    ["a timeout over an hour", { timeoutSeconds: "7200" }],
    ["an empty label", { label: "  " }],
  ])("refuses %s", async (_name, change) => {
    const action = await makeAction();
    const built = buildEditedDefinition(action, { ...draftFromAction(action), ...change });
    expect(built.ok).toBe(false);
    if (!built.ok) expect(built.errors.length).toBeGreaterThan(0);
  });
});

describe("approvalCommandHint", () => {
  it("names the host and the command", () => {
    const hint = approvalCommandHint("goodspeed");
    expect(hint).toContain("dev-mesh approve");
    expect(hint).toContain("goodspeed");
    expect(hint).toContain("will not run");
  });
});
