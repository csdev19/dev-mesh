import { defineConfig } from "tsdown";

export default defineConfig({
  entry: { index: "src/index.ts", bin: "src/bin.ts" },
  format: ["esm"],
  outDir: "dist",
  clean: true,
  sourcemap: true,
  dts: false,
  target: "es2022",
  platform: "node",
  treeshake: true,
  minify: false,
  // The workspace packages are not published: bundle them so `dev-mesh-mcp` is self-contained.
  // The MCP SDK, Convex and zod stay external, as ordinary dependencies.
  noExternal: [/^@dev-mesh\//],
});
