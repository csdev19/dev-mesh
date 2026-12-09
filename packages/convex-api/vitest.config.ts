import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // convex-test must be bundled by vite so `import.meta.glob` and the
    // edge-runtime environment (selected per file) apply to it.
    server: { deps: { inline: ["convex-test"] } },
  },
});
