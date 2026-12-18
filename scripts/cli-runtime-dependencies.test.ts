import { expect, test } from "bun:test";

import cliManifest from "../packages/docker-doctor/package.json" with { type: "json" };

test("the published CLI declares no runtime dependencies", () => {
  expect(
    cliManifest,
    "npm resolves a runtime dependency at install time, so pinning the CLI version would not pin the code it runs. Add the library to deps.alwaysBundle in packages/docker-doctor/tsdown.config.ts and list it under devDependencies instead."
  ).not.toHaveProperty("dependencies");
});
