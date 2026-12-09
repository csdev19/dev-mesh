import { describe, expect, it } from "vitest";
import { classifyArtifact, scanSecrets, type SecretKind } from "../src/classifiers";
import { InboxItemRecordSchema, InboxKindSchema, TelemetrySnapshotSchema } from "../src/schemas";

const kindOf = (text: string) => classifyArtifact(text).kind;

describe("classifyArtifact", () => {
  it("classifies localhost URLs with port and path", () => {
    expect(classifyArtifact("http://localhost:5173/checkout")).toEqual({
      kind: "localhost_url",
      port: 5173,
      path: "/checkout",
    });
    expect(classifyArtifact("https://127.0.0.1:8443/a/b?x=1#top")).toEqual({
      kind: "localhost_url",
      port: 8443,
      path: "/a/b?x=1#top",
    });
    expect(classifyArtifact("  http://0.0.0.0:3000\n")).toEqual({
      kind: "localhost_url",
      port: 3000,
      path: "/",
    });
    expect(classifyArtifact("http://localhost/health")).toEqual({
      kind: "localhost_url",
      path: "/health",
    });
  });

  it("does not treat lookalike hosts as localhost", () => {
    expect(kindOf("http://localhost.evil.com:80/x")).toBe("url");
    expect(kindOf("http://notlocalhost:3000/")).toBe("url");
  });

  it("classifies plain URLs and rejects URLs inside prose", () => {
    expect(kindOf("https://github.com/csdev19/dev-mesh/pull/12")).toBe("url");
    expect(kindOf("see https://example.com for details")).toBe("note");
    expect(kindOf("ftp://example.com/file")).toBe("note");
  });

  it("classifies diffs", () => {
    expect(kindOf("diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts")).toBe(
      "diff",
    );
    expect(kindOf("--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,3 @@\n-a\n+b")).toBe("diff");
    expect(kindOf("@@ -10,6 +10,7 @@ function f() {\n context")).toBe("diff");
  });

  it("classifies JSON objects and arrays only", () => {
    expect(kindOf('{"name":"dev-mesh","private":true}')).toBe("json");
    expect(kindOf('[1, 2, {"a": null}]')).toBe("json");
    expect(kindOf("42")).toBe("note");
    expect(kindOf('"hello"')).toBe("note");
    expect(kindOf("{not json}")).not.toBe("json");
  });

  it("classifies error output", () => {
    expect(kindOf('Traceback (most recent call last):\n  File "a.py", line 1')).toBe("error");
    expect(kindOf("TypeError: x is not a function\n    at run (/app/src/a.ts:10:5)")).toBe("error");
    expect(kindOf("    at /app/src/a.ts:10:5")).toBe("error");
    expect(kindOf("thread 'main' panicked at src/main.rs:4:5:\nboom")).toBe("error");
    expect(kindOf("panic: runtime error: index out of range")).toBe("error");
    expect(kindOf("Error: ENOENT: no such file or directory")).toBe("error");
    expect(kindOf("error[E0382]: borrow of moved value")).toBe("error");
  });

  it("classifies shell commands", () => {
    expect(kindOf("bun run test")).toBe("command");
    expect(kindOf("git log --oneline | head -5")).toBe("command");
    expect(kindOf("docker compose up -d")).toBe("command");
    expect(kindOf("ssh goodspeed")).toBe("command");
    expect(kindOf("$ ollama run llama3")).toBe("command");
    expect(kindOf("curl -s https://api.example.com/health")).toBe("command");
    expect(kindOf("cd ~/Documents && ls -la")).toBe("command");
    expect(kindOf("cargo build \\\n  --release")).toBe("command");
    expect(kindOf("# setup\nbun install\nbun run build")).toBe("command");
    expect(kindOf("DEBUG=1 npm run dev")).toBe("command");
  });

  it("does not mistake prose that starts like a command", () => {
    expect(kindOf("go to the store and buy milk")).toBe("note");
    expect(kindOf("make sure the build passes before merging")).toBe("note");
    expect(kindOf("git is great for tracking changes in a project.")).toBe("note");
    expect(kindOf("cat pictures are the best")).toBe("note");
    expect(kindOf("node is down again")).toBe("note");
    expect(kindOf("bun run test\nand then tell me how it went")).toBe("note");
  });

  it("classifies multi-line code", () => {
    expect(kindOf('import { z } from "zod";\nexport const a = z.string();\n')).toBe("code");
    expect(kindOf("function add(a, b) {\n  return a + b;\n}")).toBe("code");
    expect(kindOf("def main():\n    return 1")).toBe("code");
    expect(kindOf("const answer = 42;")).toBe("code");
  });

  it("falls back to note", () => {
    expect(kindOf("")).toBe("note");
    expect(kindOf("   \n  ")).toBe("note");
    expect(kindOf("Remember to rotate the key on Friday")).toBe("note");
    expect(kindOf("Let me know if the function works.\nThanks!")).toBe("note");
  });

  it("applies the documented precedence", () => {
    // A JSON blob with an error-looking string is still JSON.
    expect(kindOf('{"message":"Error: boom"}')).toBe("json");
    // A localhost URL beats a plain URL.
    expect(kindOf("http://localhost:3000")).toBe("localhost_url");
    // A diff beats code even though it contains braces.
    expect(kindOf("diff --git a/x b/x\n+function f() {\n+}")).toBe("diff");
  });

  it("is deterministic", () => {
    const text = "git status";
    expect(classifyArtifact(text)).toEqual(classifyArtifact(text));
  });
});

// Fixtures are assembled at runtime so no literal credential sits in the repository.
const aws = `AKIA${"ABCDEFGH12345678"}`;
const ghp = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`;
const ghPat = `github_pat_${"11ABCDEFG0abcdefghijkl_mnopqrstuvwxyz0123456789ABCDEFGHIJ"}`;
const openai = `sk-${"proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD"}`;
const openaiLegacy = `sk-${"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH"}`;
const anthropic = `sk-ant-${"api03-abcdefghijklmnopqrstuvwxyz0123456789_-ABCD"}`;
const stripe = `sk_live_${"abcdefghijklmnop12345678"}`;
const pem = `-----BEGIN ${"RSA PRIVATE KEY"}-----\nMIIE...\n-----END RSA PRIVATE KEY-----`;
const b64 = (value: object) =>
  btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const jwt = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1234567890" })}.abcdefghijklmnopqrstuvwxyz012345`;

describe("scanSecrets", () => {
  const cases: ReadonlyArray<readonly [string, string, SecretKind]> = [
    ["AWS access key", `key: ${aws}`, "aws_access_key"],
    ["GitHub classic token", `token ${ghp}`, "github_token"],
    ["GitHub fine-grained token", ghPat, "github_token"],
    ["OpenAI project key", `OPENAI=${openai}`, "openai_key"],
    ["OpenAI legacy key", openaiLegacy, "openai_key"],
    ["Anthropic key", anthropic, "anthropic_key"],
    ["Stripe live key", stripe, "stripe_key"],
    ["PEM private key", pem, "private_key"],
    ["JWT", `Authorization: Bearer ${jwt}`, "jwt"],
    ["env secret", "DB_PASSWORD=hunter2hunter2", "env_secret"],
    ["exported env token", 'export GITHUB_TOKEN="abcd1234efgh5678"', "env_secret"],
  ];

  it.each(cases)("detects %s", (_label, text, kind) => {
    const result = scanSecrets(text);
    expect(result.hasSecret).toBe(true);
    expect(result.matches).toContain(kind);
  });

  it("detects a multi-line env block and reports each distinct kind once", () => {
    const result = scanSecrets(
      `NODE_ENV=production\nAPI_KEY=abcdef123456\nSTRIPE=${stripe}\nSTRIPE2=${stripe}`,
    );
    expect(result.hasSecret).toBe(true);
    expect(result.matches).toEqual(["stripe_key", "env_secret"]);
  });

  it("never returns the matched value", () => {
    const text = `${ghp} ${anthropic} DB_PASSWORD=hunter2hunter2`;
    const result = scanSecrets(text);
    const serialized = JSON.stringify(result);
    for (const secret of [ghp, anthropic, "hunter2hunter2"]) {
      expect(serialized).not.toContain(secret);
    }
    expect(Object.keys(result).sort()).toEqual(["hasSecret", "matches"]);
  });

  describe("false-positive guards", () => {
    const clean: ReadonlyArray<readonly [string, string]> = [
      ["empty text", ""],
      ["plain prose", "Please review the PR before Friday and rotate nothing."],
      ["git SHA", "commit 6612530c0a1d2b3e4f5a69788796a5b4c3d2e1f0"],
      ["short git SHA", "git show 6612530"],
      ["UUID", "id: 3f2504e0-4f89-41d3-9a0c-0305e82c3301"],
      ["random base64 prose", "Zm9vYmFyYmF6cXV4Y29yZ2VncmF1bHRnYXJwbHl3YWxkb2ZyZWQ="],
      ["sha256 hex", "a".repeat(32) + "0123456789abcdef0123456789abcdef"],
      ["plain JSON", '{"name":"dev-mesh","version":"1.0.0","private":true}'],
      ["hyphenated sk- words", "the sk-learn-pipeline-example-docs-are-here"],
      ["word ending in sk", "task-force-assessment-framework-document-review"],
      ["AKIA too short", "AKIA1234"],
      ["lowercase akia", "akiaabcdefgh12345678"],
      ["empty env value", "API_KEY="],
      ["placeholder env value", "API_KEY=<your-api-key-here>"],
      ["env var reference", "API_KEY=${SOME_API_KEY_VALUE}"],
      ["short env value", "MAX_TOKENS=4096"],
      ["non-secret env", "NODE_ENV=production\nPORT=5173"],
      ["public key block", "-----BEGIN PUBLIC KEY-----\nMIIB...\n-----END PUBLIC KEY-----"],
      [
        "JWT-shaped but not JSON header",
        "eyJhbGciOiJIUzI1NiJ9xxxx.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig",
      ],
      ["ghp_ without enough chars", "ghp_short"],
      ["a command", "bun run test --filter @dev-mesh/domain"],
    ];

    it.each(clean)("does not flag %s", (_label, text) => {
      expect(scanSecrets(text)).toEqual({ hasSecret: false, matches: [] });
    });
  });
});

describe("inbox schemas", () => {
  it("lists the eight artifact kinds", () => {
    expect([...InboxKindSchema.options]).toEqual([
      "url",
      "localhost_url",
      "command",
      "code",
      "json",
      "diff",
      "error",
      "note",
    ]);
  });

  it("validates an inbox item record and a telemetry snapshot", () => {
    expect(
      InboxItemRecordSchema.safeParse({
        id: "i1",
        ciphertext: "abc_-",
        nonce: "def",
        keyVersion: 1,
        kind: "note",
        pinned: false,
        createdAt: 1,
      }).success,
    ).toBe(true);
    expect(InboxItemRecordSchema.safeParse({ id: "i1", kind: "other" }).success).toBe(false);
    expect(
      TelemetrySnapshotSchema.safeParse({ cpuPct: 12.5, memPct: 40, activeRuns: 0 }).success,
    ).toBe(true);
    expect(
      TelemetrySnapshotSchema.safeParse({ cpuPct: 120, memPct: 40, activeRuns: 0 }).success,
    ).toBe(false);
  });
});
