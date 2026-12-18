import { expect, test } from "bun:test";

import cliManifest from "../packages/docker-doctor/package.json" with { type: "json" };

test.each(["dependencies", "optionalDependencies", "peerDependencies"])(
  "the published CLI declares no %s",
  (field) => {
    expect(
      cliManifest,
      "npm resolves a runtime dependency at install time, so pinning the CLI version would not pin the code it runs. Add the library to deps.alwaysBundle in packages/docker-doctor/tsdown.config.ts and list it under devDependencies instead."
    ).not.toHaveProperty(field);
  }
);
