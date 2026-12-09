import { beforeAll, describe, expect, it } from "vitest";
import { generateSigningKeypair, generateWorkspaceKey, signCanonical } from "@dev-mesh/crypto";
import {
  DEFAULT_HOST_POLICY,
  ActionSpecSchema,
  type ActionRunRequest,
  type ActionSpec,
  type HostPolicy,
  type LocalCredentials,
} from "@dev-mesh/domain/schemas";
import {
  actionRunOutputAad,
  actionRunSigningBody,
  computeActionVersionHash,
  ACTION_PROPOSAL_MAX_AGE_MS,
  createNonceCache,
  isProposalRollback,
  createSignedActionRun,
  openActionRunOutput,
  resolveActionArgv,
  sealActionRunOutput,
  proposalFieldsOf,
  signActionProposal,
  signActionRunRequest,
  tailUtf8,
  verifyActionProposal,
  verifyActionRunOnRunner,
  type ActionSignerKey,
  type LocalApprovedAction,
} from "../useCases";

const NOW = 1_800_000_000_000;
const WORKSPACE = "ws1";
const RUNNER = "runner-device";
const OWNER = "owner-device";
const ACTION_ID = "action-1";

const SPEC: ActionSpec = {
  executable: "bun",
  argsTemplate: ["test", "--filter", "{{suite}}", "--timeout={{timeout}}"],
  paramsSchema: [
    { name: "suite", pattern: "[a-zA-Z0-9._/-]{1,64}", required: true },
    { name: "timeout", pattern: "[0-9]{1,5}", required: false, defaultValue: "5000" },
  ],
  cwd: "/home/dev/work/app",
  timeoutMs: 120_000,
};

const POLICY: HostPolicy = {
  trustOwners: false,
  maxConcurrentRuns: 2,
  allowedCwdPrefixes: ["/home/dev/work"],
};

let ownerKeys: Awaited<ReturnType<typeof generateSigningKeypair>>;
let otherKeys: Awaited<ReturnType<typeof generateSigningKeypair>>;
let owner: LocalCredentials;
let signers: ActionSignerKey[];
let local: LocalApprovedAction;

function credentials(deviceId: string, keys: typeof ownerKeys, role: "owner" | "guest" | "runner") {
  return {
    convexUrl: "https://example-123.convex.cloud",
    workspaceId: WORKSPACE,
    deviceId,
    role,
    deviceName: deviceId,
    deviceToken: "t".repeat(43),
    signPublicKey: keys.publicKey,
    signPrivateKey: keys.privateKey,
    workspaceKey: generateWorkspaceKey(),
    keyVersion: 1,
  } satisfies LocalCredentials;
}

beforeAll(async () => {
  ownerKeys = await generateSigningKeypair();
  otherKeys = await generateSigningKeypair();
  owner = credentials(OWNER, ownerKeys, "owner");
  signers = [{ deviceId: OWNER, signPublicKey: ownerKeys.publicKey, role: "owner" }];
  local = { actionId: ACTION_ID, approvalStatus: "approved", definition: SPEC };
});

async function issue(
  overrides: Partial<Parameters<typeof createSignedActionRun>[0]> = {},
): Promise<ActionRunRequest> {
  const result = await createSignedActionRun({
    credentials: owner,
    actionId: ACTION_ID,
    targetDeviceId: RUNNER,
    definition: SPEC,
    params: { suite: "unit" },
    nowMs: NOW,
    ...overrides,
  });
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

/** Signs an arbitrary payload with the owner key, bypassing the issuing helper's checks. */
async function signRaw(
  patch: Partial<Omit<ActionRunRequest, "signature">>,
  key = ownerKeys.privateKey,
): Promise<ActionRunRequest> {
  const base = await issue();
  const { signature: _unused, ...payload } = base;
  const result = await signActionRunRequest(key, { ...payload, ...patch });
  if (result.error) throw new Error(result.error.message);
  return result.data;
}

function verify(run: unknown, extra: Partial<Parameters<typeof verifyActionRunOnRunner>[0]> = {}) {
  return verifyActionRunOnRunner({
    run,
    localApprovedAction: local,
    ownerPublicKeys: signers,
    seenNonces: createNonceCache(),
    nowMs: NOW + 1_000,
    workspaceId: WORKSPACE,
    runnerDeviceId: RUNNER,
    policy: POLICY,
    activeRuns: 0,
    ...extra,
  });
}

async function expectRejected(result: ReturnType<typeof verify>, reason: string): Promise<void> {
  const resolved = await result;
  expect(resolved.ok).toBe(false);
  if (!resolved.ok) expect(resolved.reason).toBe(reason);
}

describe("resolveActionArgv", () => {
  it("substitutes placeholders inside individual argv elements and fills defaults", () => {
    const result = resolveActionArgv(SPEC, { suite: "src/a.test.ts" });
    expect(result.error).toBeNull();
    expect(result.data).toEqual({
      executable: "bun",
      argv: ["test", "--filter", "src/a.test.ts", "--timeout=5000"],
      cwd: "/home/dev/work/app",
      params: { suite: "src/a.test.ts", timeout: "5000" },
    });
  });

  it.each([
    ["semicolon", "; rm -rf /"],
    ["command substitution", "$(whoami)"],
    ["backticks", "`id`"],
    ["pipe", "a|b"],
    ["ampersand", "a&&b"],
    ["quote", 'a"b'],
    ["space", "a b"],
    ["newline", "ok\nrm -rf /"],
    ["carriage return", "ok\r"],
    ["null byte", "ok\0"],
    ["tab", "a\tb"],
    ["leading dash", "-rf"],
    ["double dash", "--"],
    ["unicode lookalike dot", "a․b"],
    ["unicode line separator", "a b"],
    ["huge value", "a".repeat(100_000)],
    ["empty (pattern needs 1+)", ""],
  ])("rejects %s", (_name, value) => {
    expect(resolveActionArgv(SPEC, { suite: value }).error).not.toBeNull();
  });

  it("rejects unknown, missing and non-string params", () => {
    expect(resolveActionArgv(SPEC, { suite: "a", extra: "b" }).error?.message).toContain("Unknown");
    expect(resolveActionArgv(SPEC, {}).error?.message).toContain("Missing required");
    expect(resolveActionArgv(SPEC, { suite: 5 as unknown as string }).error).not.toBeNull();
    expect(resolveActionArgv(SPEC, { suite: "a", __proto__: "x" }).error).toBeNull();
    expect(
      resolveActionArgv(SPEC, JSON.parse('{"suite":"a","__proto__":"x"}')).error?.message,
    ).toContain("Unknown");
  });

  it("never echoes a control, C1 or bidi character from an unknown parameter name", () => {
    for (const key of ["\u001b]52;c;ZXZpbA==\u0007", "\u009b2J", "x\u202egnp"]) {
      const message = resolveActionArgv(SPEC, { suite: "a", [key]: "b" }).error?.message ?? "";
      // oxlint-disable-next-line no-control-regex
      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
      expect(message).toContain("\\u{");
    }
  });

  it("anchors the pattern: a partial match is not enough", () => {
    expect(resolveActionArgv(SPEC, { suite: "ok", timeout: "12 34" }).error).not.toBeNull();
    expect(resolveActionArgv(SPEC, { suite: "ok", timeout: "123456" }).error).not.toBeNull();
  });

  it("allows a leading dash only when the param declares allowLeadingDash", () => {
    const flag: ActionSpec = {
      ...SPEC,
      argsTemplate: ["run", "{{flag}}"],
      paramsSchema: [{ name: "flag", pattern: "-{1,2}[a-z]+", required: true }],
    };
    expect(resolveActionArgv(flag, { flag: "--force" }).error).not.toBeNull();
    const allowed: ActionSpec = {
      ...flag,
      paramsSchema: [{ ...flag.paramsSchema[0]!, allowLeadingDash: true }],
    };
    expect(resolveActionArgv(allowed, { flag: "--force" }).data?.argv).toEqual(["run", "--force"]);
  });

  it("never re-scans substituted values", () => {
    const spec: ActionSpec = {
      ...SPEC,
      argsTemplate: ["echo", "{{a}}", "{{b}}"],
      paramsSchema: [
        { name: "a", pattern: ".*", required: true },
        { name: "b", pattern: ".*", required: true },
      ],
    };
    expect(resolveActionArgv(spec, { a: "{{b}}", b: "x" }).data?.argv).toEqual([
      "echo",
      "{{b}}",
      "x",
    ]);
  });

  it("keeps a value with shell metacharacters inside one argv element when the pattern allows it", () => {
    const spec: ActionSpec = {
      ...SPEC,
      argsTemplate: ["echo", "msg={{m}}"],
      paramsSchema: [{ name: "m", pattern: "[a-z ;$()`]+", required: true }],
    };
    const result = resolveActionArgv(spec, { m: "a; $(whoami)" });
    expect(result.data?.argv).toEqual(["echo", "msg=a; $(whoami)"]);
    expect(result.data?.argv).toHaveLength(2);
  });

  it.each([
    ["whitespace in executable", { executable: "bun test" }],
    ["shell metacharacter", { executable: "bun;rm" }],
    ["command substitution", { executable: "$(whoami)" }],
    ["backtick", { executable: "`id`" }],
    ["newline", { executable: "bun\nrm" }],
    ["unicode lookalike (Cyrillic u)", { executable: "bуn" }],
    ["fullwidth slash", { executable: "／bin／sh" }],
    ["placeholder in executable", { executable: "{{suite}}" }],
    ["leading dash", { executable: "-rf" }],
    ["undeclared placeholder", { argsTemplate: ["{{nope}}"] }],
    ["malformed placeholder", { argsTemplate: ["{{suite"] }],
    ["relative cwd", { cwd: "work/app" }],
    ["cwd traversal", { cwd: "/home/dev/../../etc" }],
    ["null byte in static arg", { argsTemplate: ["a\0b", "{{suite}}", "{{timeout}}"] }],
    [
      "optional param without default",
      { paramsSchema: [{ name: "suite", pattern: "a", required: false }] },
    ],
    ["duplicate param", { paramsSchema: [SPEC.paramsSchema[0]!, SPEC.paramsSchema[0]!] }],
    [
      "pattern breaking out of its anchors",
      { paramsSchema: [{ name: "suite", pattern: "a)|(?:b", required: true }] },
    ],
    [
      "nested quantifier (ReDoS)",
      { paramsSchema: [{ name: "suite", pattern: "(a+)+", required: true }] },
    ],
    [
      "alternation under quantifier (ReDoS)",
      { paramsSchema: [{ name: "suite", pattern: "(a|aa)+", required: true }] },
    ],
    ["back-reference", { paramsSchema: [{ name: "suite", pattern: "(a)\\1", required: true }] }],
  ])("rejects a definition with %s", (_name, patch) => {
    const bad = { ...SPEC, ...patch } as ActionSpec;
    expect(ActionSpecSchema.safeParse(bad).success).toBe(false);
    expect(resolveActionArgv(bad, { suite: "a" }).error?.code).toBe("INVALID_INPUT");
  });
});

describe("computeActionVersionHash", () => {
  it("is stable across key order, param order and omitted optional flags", async () => {
    const base = await computeActionVersionHash(SPEC);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    const reordered: ActionSpec = {
      timeoutMs: SPEC.timeoutMs,
      cwd: SPEC.cwd,
      paramsSchema: [
        {
          required: false,
          defaultValue: "5000",
          pattern: "[0-9]{1,5}",
          name: "timeout",
          allowLeadingDash: false,
        },
        { required: true, pattern: "[a-zA-Z0-9._/-]{1,64}", name: "suite" },
      ],
      argsTemplate: [...SPEC.argsTemplate],
      executable: SPEC.executable,
    };
    expect(await computeActionVersionHash(reordered)).toBe(base);
  });

  it.each([
    ["executable", { executable: "node" }],
    [
      "argsTemplate",
      { argsTemplate: ["test", "--filter", "{{suite}}", "--timeout={{timeout}}", "--bail"] },
    ],
    ["cwd", { cwd: "/home/dev/work/other" }],
    ["timeoutMs", { timeoutMs: 60_000 }],
    [
      "param pattern",
      {
        paramsSchema: [{ ...SPEC.paramsSchema[0]!, pattern: "[a-z]{1,64}" }, SPEC.paramsSchema[1]!],
      },
    ],
    [
      "param required",
      { paramsSchema: [SPEC.paramsSchema[0]!, { ...SPEC.paramsSchema[1]!, required: true }] },
    ],
    [
      "param default",
      { paramsSchema: [SPEC.paramsSchema[0]!, { ...SPEC.paramsSchema[1]!, defaultValue: "6000" }] },
    ],
    [
      "param maxLength",
      { paramsSchema: [{ ...SPEC.paramsSchema[0]!, maxLength: 8 }, SPEC.paramsSchema[1]!] },
    ],
    [
      "param allowLeadingDash",
      {
        paramsSchema: [{ ...SPEC.paramsSchema[0]!, allowLeadingDash: true }, SPEC.paramsSchema[1]!],
      },
    ],
    [
      "param name",
      {
        paramsSchema: [{ ...SPEC.paramsSchema[0]!, name: "suite2" }, SPEC.paramsSchema[1]!],
        argsTemplate: ["test", "{{suite2}}", "{{timeout}}"],
      },
    ],
  ])("changes when %s changes", async (_name, patch) => {
    expect(await computeActionVersionHash({ ...SPEC, ...patch } as ActionSpec)).not.toBe(
      await computeActionVersionHash(SPEC),
    );
  });

  it("ignores presets, label and description (Tier 1 edits)", async () => {
    const withPresets = {
      ...SPEC,
      slug: "t",
      label: "A",
      presets: [{ name: "fast", params: { suite: "unit" } }],
    };
    const changed = {
      ...withPresets,
      label: "B",
      description: "x",
      presets: [{ name: "other", params: { suite: "e2e" } }],
    };
    expect(await computeActionVersionHash(withPresets)).toBe(
      await computeActionVersionHash(changed),
    );
  });
});

describe("verifyActionRunOnRunner", () => {
  it("accepts a valid run and returns the command built from the LOCAL definition", async () => {
    const run = await issue();
    const result = await verify(run);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.command.argv).toEqual(["test", "--filter", "unit", "--timeout=5000"]);
      expect(result.versionHash).toBe(run.actionVersionHash);
    }
  });

  it("covers every documented field in the signed body", async () => {
    const run = await issue();
    expect(Object.keys(actionRunSigningBody(run)).sort()).toEqual(
      [
        "actionId",
        "actionVersionHash",
        "cwd",
        "expiresAt",
        "issuedAt",
        "issuerDeviceId",
        "nonce",
        "params",
        "purpose",
        "runId",
        "targetDeviceId",
        "workspaceId",
      ].sort(),
    );
    expect(actionRunSigningBody(run).purpose).toBe("action-run/v1");
  });

  it.each([
    ["actionVersionHash", { actionVersionHash: "0".repeat(64) }],
    ["params", { params: { suite: "other", timeout: "5000" } }],
    ["cwd", { cwd: "/home/dev/work/evil" }],
    ["targetDeviceId", { targetDeviceId: RUNNER }],
    ["runId", { runId: "r".repeat(20) }],
    ["actionId", { actionId: "action-2" }],
    ["issuedAt", { issuedAt: NOW + 1 }],
    ["expiresAt", { expiresAt: NOW + 59_999 }],
    ["nonce", { nonce: "n".repeat(22) }],
    ["workspaceId", { workspaceId: "ws-evil" }],
    ["issuerDeviceId", { issuerDeviceId: "owner-2" }],
  ])("detects tampering with %s after signing", async (_field, patch) => {
    // Sign for a different target so `targetDeviceId`/`workspaceId` patches really change a field.
    const run = await issue({ targetDeviceId: "someone-else" });
    const tampered = { ...run, ...patch };
    // Fields set to their current value are not tampering; skip the no-op rows.
    const changed = (Object.keys(patch) as (keyof typeof patch)[]).some(
      (key) => JSON.stringify(run[key]) !== JSON.stringify(patch[key]),
    );
    expect(changed).toBe(true);
    const result = await verify(tampered, { runnerDeviceId: tampered.targetDeviceId });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(["BAD_SIGNATURE", "TARGET_MISMATCH", "NOT_OWNER"]).toContain(result.reason);
  });

  it("reports BAD_SIGNATURE when a covered field is flipped on a run addressed to this host", async () => {
    const run = await issue();
    await expectRejected(
      verify({ ...run, params: { suite: "other", timeout: "5000" } }),
      "BAD_SIGNATURE",
    );
    await expectRejected(verify({ ...run, cwd: "/home/dev/work/evil" }), "BAD_SIGNATURE");
    await expectRejected(verify({ ...run, actionVersionHash: "0".repeat(64) }), "BAD_SIGNATURE");
    await expectRejected(
      verify({ ...run, signature: run.signature.slice(1) + "A" }),
      "BAD_SIGNATURE",
    );
  });

  it("rejects a run re-addressed to this host after signing for another one", async () => {
    const run = await issue({ targetDeviceId: "other-runner" });
    await expectRejected(verify({ ...run, targetDeviceId: RUNNER }), "BAD_SIGNATURE");
  });

  it("rejects a run signed for another device (TARGET_MISMATCH), and another workspace", async () => {
    await expectRejected(
      verify(await issue({ targetDeviceId: "other-runner" })),
      "TARGET_MISMATCH",
    );
    await expectRejected(verify(await issue(), { workspaceId: "ws2" }), "TARGET_MISMATCH");
  });

  it("rejects a signer that is not a pinned owner", async () => {
    const run = await issue();
    await expectRejected(verify(run, { ownerPublicKeys: [] }), "NOT_OWNER");
    for (const entry of [
      { role: "runner" as const },
      { role: "guest" as const },
      { role: "owner" as const, revokedAt: NOW - 1 },
    ]) {
      await expectRejected(
        verify(run, {
          ownerPublicKeys: [{ deviceId: OWNER, signPublicKey: ownerKeys.publicKey, ...entry }],
        }),
        "NOT_OWNER",
      );
    }
  });

  it("rejects the runner's own key and an attacker key impersonating an owner id", async () => {
    const byAttacker = await signRaw({}, otherKeys.privateKey);
    await expectRejected(verify(byAttacker), "BAD_SIGNATURE");
    const runnerIssued = await signRaw({ issuerDeviceId: RUNNER }, otherKeys.privateKey);
    await expectRejected(verify(runnerIssued), "NOT_OWNER");
  });

  it("does not accept a signature made for another purpose", async () => {
    const run = await issue();
    const { signature: _s, ...payload } = run;
    const foreign = await signCanonical(ownerKeys.privateKey, {
      ...actionRunSigningBody(payload),
      purpose: "action-proposal/v1",
    });
    await expectRejected(verify({ ...run, signature: foreign }), "BAD_SIGNATURE");
    const noPurpose = await signCanonical(ownerKeys.privateKey, payload);
    await expectRejected(verify({ ...run, signature: noPurpose }), "BAD_SIGNATURE");
  });

  it("rejects stale and future-dated runs (>60 s) but accepts the boundary", async () => {
    const run = await issue({ validityMs: 300_000 });
    await expectRejected(verify(run, { nowMs: NOW + 60_001 }), "STALE");
    await expectRejected(verify(run, { nowMs: NOW - 60_001 }), "STALE");
    expect((await verify(run, { nowMs: NOW + 60_000 })).ok).toBe(true);
    expect((await verify(run, { nowMs: NOW - 60_000 })).ok).toBe(true);
  });

  it("rejects a run issued before the daemon started", async () => {
    await expectRejected(verify(await issue(), { minIssuedAtMs: NOW + 1 }), "STALE");
  });

  it("rejects an expired run that is still fresh", async () => {
    const run = await issue({ validityMs: 5_000 });
    await expectRejected(verify(run, { nowMs: NOW + 5_000 }), "EXPIRED");
    expect((await verify(run, { nowMs: NOW + 4_999 })).ok).toBe(true);
  });

  it("refuses to sign or accept a validity window that is empty or too long", async () => {
    expect(
      (
        await createSignedActionRun({
          credentials: owner,
          actionId: ACTION_ID,
          targetDeviceId: RUNNER,
          definition: SPEC,
          params: { suite: "a" },
          nowMs: NOW,
          validityMs: 600_000,
        })
      ).error,
    ).not.toBeNull();
    const base = await issue();
    const { signature: _s, ...payload } = base;
    expect(
      (
        await signActionRunRequest(ownerKeys.privateKey, {
          ...payload,
          expiresAt: payload.issuedAt,
        })
      ).error,
    ).not.toBeNull();
  });

  it("rejects a replayed nonce, including from a second concurrent verification", async () => {
    const seen = createNonceCache();
    const run = await issue();
    expect((await verify(run, { seenNonces: seen })).ok).toBe(true);
    await expectRejected(verify(run, { seenNonces: seen }), "REPLAY");

    const fresh = createNonceCache();
    const second = await issue();
    const outcomes = await Promise.all([
      verify(second, { seenNonces: fresh }),
      verify(second, { seenNonces: fresh }),
    ]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
  });

  it("does not consume the nonce of a rejected run", async () => {
    const seen = createNonceCache();
    const run = await issue();
    await expectRejected(
      verify(run, { seenNonces: seen, localApprovedAction: null }),
      "NOT_APPROVED",
    );
    expect((await verify(run, { seenNonces: seen })).ok).toBe(true);
  });

  it("fails closed when the replay cache is full of live nonces", async () => {
    const seen = createNonceCache({ maxEntries: 1 });
    expect((await verify(await issue(), { seenNonces: seen })).ok).toBe(true);
    await expectRejected(verify(await issue(), { seenNonces: seen }), "REPLAY_CACHE_FULL");
  });

  it("rejects a run for an action that is unknown, unapproved or at another version", async () => {
    const run = await issue();
    await expectRejected(verify(run, { localApprovedAction: null }), "NOT_APPROVED");
    await expectRejected(
      verify(run, { localApprovedAction: { ...local, approvalStatus: "pending_approval" } }),
      "NOT_APPROVED",
    );
    await expectRejected(
      verify(run, { localApprovedAction: { ...local, approvalStatus: "rejected" } }),
      "NOT_APPROVED",
    );
    await expectRejected(
      verify(run, { localApprovedAction: { ...local, actionId: "other" } }),
      "NOT_APPROVED",
    );
    const edited = { ...local, definition: { ...SPEC, executable: "node" } };
    await expectRejected(verify(run, { localApprovedAction: edited }), "VERSION_MISMATCH");
    // A validly signed run for a version the host never approved.
    const stale = await signRaw({ actionVersionHash: "a".repeat(64) });
    await expectRejected(verify(stale), "VERSION_MISMATCH");
  });

  it("enforces the allowed cwd prefixes and the approved cwd", async () => {
    const run = await issue();
    await expectRejected(
      verify(run, { policy: { ...POLICY, allowedCwdPrefixes: [] } }),
      "CWD_NOT_ALLOWED",
    );
    await expectRejected(
      verify(run, { policy: { ...POLICY, allowedCwdPrefixes: ["/srv"] } }),
      "CWD_NOT_ALLOWED",
    );
    // Sibling directory sharing a textual prefix.
    await expectRejected(
      verify(run, { policy: { ...POLICY, allowedCwdPrefixes: ["/home/dev/work/ap"] } }),
      "CWD_NOT_ALLOWED",
    );
    // A signed run whose cwd differs from the approved one.
    const moved = await signRaw({ cwd: "/home/dev/work/other" });
    await expectRejected(verify(moved), "CWD_NOT_ALLOWED");
    // Traversal and relative cwd never normalise into an allowed path.
    for (const cwd of [
      "/home/dev/work/../../../etc",
      "home/dev/work/app",
      "/home/dev/work/app/..",
    ]) {
      await expectRejected(verify(await signRaw({ cwd })), "CWD_NOT_ALLOWED");
    }
    // Lexically redundant but equivalent spelling of the approved cwd is accepted.
    expect((await verify(await signRaw({ cwd: "/home/dev//work/./app/" }))).ok).toBe(true);
  });

  it("rejects params the LOCAL definition does not accept, even when an owner signed them", async () => {
    const attempts: Record<string, string>[] = [
      { suite: "; rm -rf /" },
      { suite: "$(whoami)", timeout: "1" },
      { suite: "a", timeout: "1", extra: "x" },
      { timeout: "1" },
      { suite: "-rf" },
      { suite: "a\nb" },
    ];
    for (const params of attempts) {
      await expectRejected(verify(await signRaw({ params })), "INVALID_PARAMS");
    }
  });

  it("caps concurrent runs without consuming the nonce", async () => {
    const seen = createNonceCache();
    const run = await issue();
    const busy = await verify(run, { seenNonces: seen, activeRuns: 2 });
    expect(busy).toMatchObject({ ok: false, reason: "TOO_MANY_CONCURRENT", retryable: true });
    expect((await verify(run, { seenNonces: seen, activeRuns: 1 })).ok).toBe(true);
  });

  it("rejects malformed rows", async () => {
    await expectRejected(verify(null), "INVALID_RUN");
    await expectRejected(verify({ ...(await issue()), nonce: "short" }), "INVALID_RUN");
  });
});

describe("issuing runs", () => {
  it("refuses guest and runner credentials and invalid params locally", async () => {
    for (const role of ["guest", "runner"] as const) {
      const result = await createSignedActionRun({
        credentials: credentials("x", ownerKeys, role),
        actionId: ACTION_ID,
        targetDeviceId: RUNNER,
        definition: SPEC,
        params: { suite: "a" },
        nowMs: NOW,
      });
      expect(result.error?.code).toBe("UNAUTHORIZED");
    }
    const bad = await createSignedActionRun({
      credentials: owner,
      actionId: ACTION_ID,
      targetDeviceId: RUNNER,
      definition: SPEC,
      params: { suite: '"; touch /tmp/pwned' },
      nowMs: NOW,
    });
    expect(bad.error?.code).toBe("INVALID_INPUT");
  });

  it("generates unique run ids and nonces", async () => {
    const [a, b] = [await issue(), await issue()];
    expect(a.runId).not.toBe(b.runId);
    expect(a.nonce).not.toBe(b.nonce);
  });
});

describe("nonce cache", () => {
  it("expires entries after the ttl and stays bounded", () => {
    const cache = createNonceCache({ maxEntries: 2, ttlMs: 1_000 });
    expect(cache.add("a", 0)).toBe("added");
    expect(cache.add("a", 10)).toBe("duplicate");
    expect(cache.add("b", 20)).toBe("added");
    expect(cache.add("c", 30)).toBe("full");
    expect(cache.has("a", 999)).toBe(true);
    expect(cache.has("a", 1_000)).toBe(false);
    expect(cache.add("c", 1_001)).toBe("added");
  });
});

describe("verifyActionProposal (trustOwners)", () => {
  const META = {
    slug: "build",
    label: "Build",
    presets: [] as { name: string; params: Record<string, string> }[],
  };
  const EDITED: ActionSpec & typeof META = { ...SPEC, ...META, executable: "node" };
  let editedHash: string;

  beforeAll(async () => {
    editedHash = await computeActionVersionHash(EDITED);
  });

  async function proposal(
    overrides: {
      keys?: typeof ownerKeys;
      proposedAt?: number;
      proposer?: string;
      spec?: ActionSpec & Partial<typeof META>;
      hash?: string;
      meta?: Partial<Parameters<typeof signActionProposal>[1]>;
    } = {},
  ) {
    const spec = { ...META, ...(overrides.spec ?? EDITED) };
    const versionHash = overrides.hash ?? (await computeActionVersionHash(spec));
    const proposedAt = overrides.proposedAt ?? NOW;
    const signed = await signActionProposal((overrides.keys ?? ownerKeys).privateKey, {
      workspaceId: WORKSPACE,
      actionId: ACTION_ID,
      targetDeviceId: RUNNER,
      proposerDeviceId: overrides.proposer ?? OWNER,
      versionHash,
      issuedAt: proposedAt,
      ...proposalFieldsOf(spec),
      ...overrides.meta,
    });
    return {
      workspaceId: WORKSPACE,
      actionId: ACTION_ID,
      targetDeviceId: RUNNER,
      proposerDeviceId: overrides.proposer ?? OWNER,
      definition: spec,
      versionHash,
      proposerSignature: signed.data ?? undefined,
      proposedAt,
    };
  }

  function decide(
    proposalInput: Awaited<ReturnType<typeof proposal>>,
    extra: Partial<Parameters<typeof verifyActionProposal>[0]> = {},
  ) {
    return verifyActionProposal({
      proposal: proposalInput,
      localApprovedAction: local,
      ownerPublicKeys: signers,
      policy: { ...POLICY, trustOwners: true },
      workspaceId: WORKSPACE,
      runnerDeviceId: RUNNER,
      nowMs: NOW,
      ...extra,
    });
  }

  it("a preset-only change keeps the hash and needs nothing", async () => {
    const result = await decide(await proposal({ spec: SPEC }), { policy: POLICY });
    expect(result.decision).toBe("unchanged");
  });

  it("requires local approval with trustOwners off, even with a valid signature", async () => {
    const result = await decide(await proposal(), { policy: { ...POLICY, trustOwners: false } });
    expect(result).toMatchObject({ decision: "pending_approval", reason: "TRUST_OWNERS_DISABLED" });
  });

  it("auto-approves an owner-signed edit when trustOwners is on", async () => {
    const result = await decide(await proposal());
    expect(result).toMatchObject({ decision: "approve", versionHash: editedHash });
    // What the host writes is the verified definition, under the signed slug.
    expect(result.decision === "approve" && result.definition.slug).toBe("build");
  });

  it("binds the signature to the slug, label and presets the host will write", async () => {
    const signed = await proposal();
    for (const tampered of [
      { slug: "deploy" },
      { label: "Totally harmless" },
      { description: "added later" },
      { presets: [{ name: "evil", params: {} }] },
    ]) {
      const swapped = { ...signed, definition: { ...signed.definition, ...tampered } };
      expect(await decide(swapped), JSON.stringify(tampered)).toMatchObject({
        decision: "pending_approval",
        reason: "BAD_SIGNATURE",
      });
    }
  });

  it("does not accept a v1 signature over the hash alone", async () => {
    const { signCanonical } = await import("@dev-mesh/crypto");
    const v1 = await signCanonical(ownerKeys.privateKey, {
      purpose: "action-proposal/v1",
      workspaceId: WORKSPACE,
      actionId: ACTION_ID,
      targetDeviceId: RUNNER,
      proposerDeviceId: OWNER,
      versionHash: editedHash,
      issuedAt: NOW,
    });
    expect(await decide({ ...(await proposal()), proposerSignature: v1 })).toMatchObject({
      decision: "pending_approval",
      reason: "BAD_SIGNATURE",
    });
  });

  it("refuses a proposal at or below the persistent high-water mark, even with no local entry", async () => {
    for (const highWaterMs of [NOW, NOW + 5]) {
      expect(
        await decide(await proposal(), { highWaterMs, localApprovedAction: null }),
      ).toMatchObject({
        decision: "pending_approval",
        reason: "STALE_PROPOSAL",
      });
    }
    expect(await decide(await proposal(), { highWaterMs: NOW - 1 })).toMatchObject({
      decision: "approve",
    });
  });

  it("never auto-applies a properly signed proposal that is older than ten minutes", async () => {
    const old = await proposal({ proposedAt: NOW - ACTION_PROPOSAL_MAX_AGE_MS - 1 });
    expect(await decide(old)).toMatchObject({
      decision: "pending_approval",
      reason: "STALE_PROPOSAL",
    });
    const fresh = await proposal({ proposedAt: NOW - ACTION_PROPOSAL_MAX_AGE_MS + 1_000 });
    expect(await decide(fresh)).toMatchObject({ decision: "approve" });
  });

  it("flags rollbacks with isProposalRollback", () => {
    expect(isProposalRollback(5, 5)).toBe(true);
    expect(isProposalRollback(4, 5)).toBe(true);
    expect(isProposalRollback(6, 5)).toBe(false);
  });

  it("falls back to local approval for every way the signature can be wrong", async () => {
    const cases: [
      string,
      Awaited<ReturnType<typeof proposal>>,
      Partial<Parameters<typeof verifyActionProposal>[0]>,
    ][] = [
      ["MISSING_SIGNATURE", { ...(await proposal()), proposerSignature: undefined }, {}],
      ["BAD_SIGNATURE", await proposal({ keys: otherKeys }), {}],
      ["NOT_OWNER", await proposal({ proposer: "someone" }), {}],
      [
        "NOT_OWNER",
        await proposal(),
        { ownerPublicKeys: [{ ...signers[0]!, role: "runner" as const }] },
      ],
      ["NOT_OWNER", await proposal(), { ownerPublicKeys: [{ ...signers[0]!, revokedAt: 1 }] }],
      ["TARGET_MISMATCH", await proposal(), { runnerDeviceId: "other-host" }],
      [
        "STALE_PROPOSAL",
        await proposal({ proposedAt: NOW - 10 }),
        { localApprovedAction: { ...local, lastProposalIssuedAt: NOW } },
      ],
      ["STALE_PROPOSAL", await proposal({ proposedAt: NOW + 120_000 }), {}],
      ["CWD_NOT_ALLOWED", await proposal({ spec: { ...EDITED, cwd: "/etc" } }), {}],
    ];
    for (const [reason, input, extra] of cases) {
      expect(await decide(input, extra)).toMatchObject({ decision: "pending_approval", reason });
    }
  });

  it("does not let a signature for one definition approve another", async () => {
    const signedForEdited = await proposal();
    const swapped = { ...signedForEdited, definition: { ...EDITED, executable: "sh" } };
    expect(await decide(swapped)).toEqual({ decision: "reject", reason: "HASH_MISMATCH" });
  });

  it("rejects a malformed definition", async () => {
    const bad = { ...(await proposal()), definition: { ...EDITED, executable: "sh -c" } };
    expect(await decide(bad)).toEqual({ decision: "reject", reason: "INVALID_DEFINITION" });
  });

  it("does not accept a run signature as a proposal signature", async () => {
    const run = await issue();
    const forged = { ...(await proposal()), proposerSignature: run.signature };
    expect(await decide(forged)).toMatchObject({
      decision: "pending_approval",
      reason: "BAD_SIGNATURE",
    });
  });
});

describe("action run output", () => {
  it("keeps the last 16 KB on a character boundary and round-trips through E2EE", async () => {
    const text = "é".repeat(20_000);
    const tail = tailUtf8(text);
    expect(new TextEncoder().encode(tail).length).toBeLessThanOrEqual(16 * 1024);
    expect(tail.length).toBeGreaterThan(8_000);
    expect(tail).toBe("é".repeat(tail.length));

    const key = generateWorkspaceKey();
    const sealed = await sealActionRunOutput({
      workspaceKey: key,
      workspaceId: WORKSPACE,
      runId: "r".repeat(20),
      keyVersion: 2,
      text,
    });
    expect(sealed.error).toBeNull();
    expect(sealed.data?.outputCiphertext.length).toBeLessThanOrEqual(24 * 1024);
    const run = { workspaceId: WORKSPACE, runId: "r".repeat(20), ...sealed.data! };
    expect((await openActionRunOutput({ 2: key }, run)).data).toBe(tail);
    expect(
      (await openActionRunOutput({ 2: key }, { ...run, runId: "s".repeat(20) })).error?.code,
    ).toBe("DECRYPT_FAILED");
    expect(actionRunOutputAad(WORKSPACE, "r", 1)).not.toBe(actionRunOutputAad(WORKSPACE, "r", 2));
  });

  it("worst case 16 KB of incompressible bytes still fits the base64 budget", async () => {
    const sealed = await sealActionRunOutput({
      workspaceKey: generateWorkspaceKey(),
      workspaceId: WORKSPACE,
      runId: "r".repeat(20),
      keyVersion: 1,
      text: "x".repeat(5_000_000),
    });
    expect(sealed.data?.outputCiphertext.length).toBeLessThan(24 * 1024);
  });
});

describe("defaults", () => {
  it("fails closed", () => {
    expect(DEFAULT_HOST_POLICY).toEqual({
      trustOwners: false,
      maxConcurrentRuns: 1,
      allowedCwdPrefixes: [],
    });
  });
});
