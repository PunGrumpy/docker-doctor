import { defineConfig } from "tsdown";

const LIBRARY = "src/index.ts";

export default defineConfig({
  // agent-install's jsonc-parser resolves to a UMD build that loads its
  // own files with a runtime require, which a bundle cannot follow.
  alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
  banner: {
    js: "#!/usr/bin/env node",
  },
  clean: true,
  // Ship the agent skill with the package so `docker-doctor install` and the
  // post-scan handoff can copy it into agents' skills dirs.
  copy: [{ from: "../../skills/docker-doctor", to: "skill" }],
  deps: {
    alwaysBundle: [
      "@docker-doctor/core",
      "agent-install",
      "chalk",
      "commander",
      "yaml",
    ],
  },
  dts: {
    eager: true,
    entry: LIBRARY,
    generator: "oxc",
  },
  entry: [LIBRARY, "src/cli.ts", "src/scan-worker.ts"],
  // Only the library is ever loaded with require. The bin is dist/cli.mjs.
  format: { cjs: { entry: { index: LIBRARY } }, esm: {} },
  minify: false,
  shims: true,
  sourcemap: true,
  target: "es2022",
});
