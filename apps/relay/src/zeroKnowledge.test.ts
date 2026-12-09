import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = import.meta.dirname;

/** Production sources the Worker bundles: everything but tests, the harness and the generated file. */
const productionFiles = readdirSync(SRC).filter(
  (name) =>
    name.endsWith(".ts") &&
    !name.endsWith(".test.ts") &&
    name !== "testHarness.ts" &&
    name !== "env.generated.ts",
);

describe("the relay cannot read plaintext", () => {
  it("has production sources to check", () => {
    expect(productionFiles).toEqual(
      expect.arrayContaining(["envelope.ts", "room.ts", "router.ts", "index.ts"]),
    );
  });

  it("imports no cryptography and no Dev Mesh package", () => {
    for (const file of productionFiles) {
      const source = readFileSync(join(SRC, file), "utf8");
      const imports = [...source.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)].map((m) => m[1]!);
      for (const specifier of imports) {
        const allowed =
          specifier.startsWith("./") || specifier === "@varlock/cloudflare-integration/init";
        expect(allowed, `${file} imports ${specifier}`).toBe(true);
      }
      expect(source, file).not.toMatch(/\bcrypto\b|\bsubtle\b|TextDecoder|atob|btoa|JSON\.parse/);
    }
  });

  it("never writes to the console", () => {
    for (const file of productionFiles) {
      expect(readFileSync(join(SRC, file), "utf8"), file).not.toMatch(/console\./);
    }
  });
});
