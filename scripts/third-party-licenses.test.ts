import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import cliManifest from "../packages/docker-doctor/package.json" with { type: "json" };
import type { BundledPackage } from "./sync-third-party-licenses";
import {
  NOTICES_PATH,
  buildCli,
  bundledPackages,
  packageDirectory,
  renderNotices,
} from "./sync-third-party-licenses";

describe("the CLI's third-party licence notices", () => {
  let bundled: BundledPackage[] = [];

  // A turbo cache miss runs the full CLI build, which outlasts the default
  // five-second hook timeout.
  beforeAll(
    () => {
      buildCli();
      bundled = bundledPackages();
    },
    { timeout: 120_000 }
  );

  test("the build bundles third-party packages", () => {
    expect(bundled.map((bundledPackage) => bundledPackage.name)).toContain(
      "commander"
    );
  });

  test("every bundled package has its licence in the notices file", () => {
    const notices = existsSync(NOTICES_PATH)
      ? readFileSync(NOTICES_PATH, "utf-8")
      : "";

    for (const { licenseText, name, version } of bundled) {
      expect(
        notices,
        `${name} ${version} is bundled into the CLI, so its licence must ship with it. Run \`bun run licenses:sync\`.`
      ).toContain(`## ${name} ${version}\n`);
      expect(notices).toContain(licenseText);
    }
  });

  test("the published package includes the notices file", () => {
    expect(cliManifest.files).toContain("THIRD-PARTY-LICENSES.md");
  });
});

test("a licence with a code block in it stays in its own", () => {
  const licenseText = "Use it so:\n\n````sh\nnpm test\n````";

  const notices = renderNotices([
    { license: "MIT", licenseText, name: "example", version: "1.2.3" },
  ]);

  expect(notices).toEndWith(`\n\`\`\`\`\`text\n${licenseText}\n\`\`\`\`\`\n`);
});

test("a scoped package keeps both segments of its name", () => {
  expect(
    packageDirectory(
      "/repo/node_modules/.bun/@iarna+toml@2.2.5/node_modules/@iarna/toml/lib/toml.js"
    )
  ).toBe("/repo/node_modules/.bun/@iarna+toml@2.2.5/node_modules/@iarna/toml");
});

test("a Windows path gives the package directory with forward slashes", () => {
  expect(
    packageDirectory(
      String.raw`C:\repo\node_modules\.bun\yaml@2.9.1\node_modules\yaml\dist\index.js`
    )
  ).toBe("C:/repo/node_modules/.bun/yaml@2.9.1/node_modules/yaml");
});

test("a scoped package on a Windows path keeps both segments of its name", () => {
  expect(
    packageDirectory(
      String.raw`C:\repo\node_modules\.bun\@iarna+toml@2.2.5\node_modules\@iarna\toml\lib\toml.js`
    )
  ).toBe(
    "C:/repo/node_modules/.bun/@iarna+toml@2.2.5/node_modules/@iarna/toml"
  );
});

test("a workspace source is not a bundled package", () => {
  expect(packageDirectory("/repo/packages/core/src/index.ts")).toBeNull();
});
