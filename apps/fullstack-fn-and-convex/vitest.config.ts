import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Separate from vite.config.ts on purpose: that file loads the TanStack Start and
// Cloudflare plugins, which the unit tests must not start. The React plugin runs
// with the same StyleX Babel options as the build, so component tests render the
// real styles. Component tests opt into jsdom with a `@vitest-environment jsdom`
// docblock; the pure `src/lib` tests stay on the faster node environment.
const require = createRequire(import.meta.url);
const { stylexOptions } = require("./stylex.options.cjs") as {
  stylexOptions: Record<string, unknown>;
};

export default defineConfig({
  // vitest bundles its own copy of vite's types (7.3.0) while the React plugin
  // resolves 7.3.1, so the plugin type is structurally unrelated until they dedupe.
  plugins: [
    react({
      babel: { plugins: [["@stylexjs/babel-plugin", stylexOptions]] },
    }) as never,
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // The package's `development` export points at its own source, which uses its own
      // `@/` alias; tests render the built bundle instead (build the workspace first).
      "@dev-mesh/web-ui": fileURLToPath(
        new URL("../../packages/web-ui/dist/index.es.js", import.meta.url),
      ),
    },
    // One React for the app, web-ui and base-ui, or hooks throw "Invalid hook call".
    dedupe: ["react", "react-dom", "@base-ui/react"],
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
  },
});
