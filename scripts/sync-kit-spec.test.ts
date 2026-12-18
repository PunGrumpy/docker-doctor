import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { syncCliPin, syncKitDescriptor, syncKitDocs } from "./sync-kit-spec";

const ROOT = path.join(import.meta.dir, "..");
const DESCRIPTOR = path.join(ROOT, "kits/docker-doctor/docker-doctor.yaml");
const KIT_README = path.join(ROOT, "kits/docker-doctor/README.md");

const SANDBOXES_GUIDE = path.join(
  ROOT,
  "apps/web/content/docs/guides/docker-sandboxes.mdx"
);

const HOMEPAGE_SANDBOXES = path.join(
  ROOT,
  "apps/web/components/sections/sandboxes.tsx"
);

const CI_GUIDE = path.join(
  ROOT,
  "apps/web/content/docs/guides/ci-and-git-hooks.mdx"
);

const CLI_MANIFEST = path.join(ROOT, "packages/docker-doctor/package.json");
const KIT_MANIFEST = path.join(ROOT, "kits/docker-doctor/package.json");
const MANIFEST_VERSION = /^ {2}"version": "(?<version>[^"]+)",$/mu;

const changedLines = (before: string, after: string): string[] => {
  const old = before.split("\n");

  return after.split("\n").filter((line, index) => line !== old[index]);
};

describe("syncKitDescriptor", () => {
  test("rewrites only the kit version and the CLI pin in the real descriptor", () => {
    const before = fs.readFileSync(DESCRIPTOR, "utf-8");

    const after = syncKitDescriptor(before, {
      cliVersion: "8.8.8",
      kitVersion: "9.9.9",
    });

    expect(changedLines(before, after)).toEqual([
      'version: "9.9.9"',
      '    default: "8.8.8"',
    ]);
  });

  test("refuses a v2 spec.yaml, which has no cliVersion arg", () => {
    const v2 = [
      'schemaVersion: "2"',
      'version: "0.1.14"',
      "        npm install -g @docker-doctor/cli@0.9.1",
      "",
    ].join("\n");

    expect(() =>
      syncKitDescriptor(v2, { cliVersion: "0.9.1", kitVersion: "0.1.14" })
    ).toThrow("cliVersion");
  });

  test("refuses a descriptor whose version is not a quoted literal", () => {
    const unquoted = [
      "version: 0.1.14",
      "args:",
      "  cliVersion:",
      '    default: "0.9.1"',
      "",
    ].join("\n");

    expect(() =>
      syncKitDescriptor(unquoted, { cliVersion: "0.9.1", kitVersion: "0.1.14" })
    ).toThrow("version");
  });
});

describe("syncKitDocs", () => {
  test("moves the install example to the new version in the real docs", () => {
    for (const doc of [KIT_README, SANDBOXES_GUIDE, HOMEPAGE_SANDBOXES]) {
      const before = fs.readFileSync(doc, "utf-8");
      const changed = changedLines(before, syncKitDocs(before, "9.9.9"));

      expect(changed).toHaveLength(1);
      expect(changed[0]).toContain("docker-doctor-kit:9.9.9 claude");
    }
  });

  test("keeps the last v2 kit and the latest tag", () => {
    const source = [
      "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:0.2.3 claude",
      "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:0.1.14 claude",
      "-t docker.io/pungrumpy/docker-doctor-kit:latest",
    ].join("\n");

    expect(syncKitDocs(source, "0.2.4").split("\n")).toEqual([
      "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:0.2.4 claude",
      "sbx run --kit docker.io/pungrumpy/docker-doctor-kit:0.1.14 claude",
      "-t docker.io/pungrumpy/docker-doctor-kit:latest",
    ]);
  });
});

describe("syncCliPin", () => {
  test("moves the pinned CLI example to the new version and leaves latest alone", () => {
    const before = fs.readFileSync(CI_GUIDE, "utf-8");
    const changed = changedLines(before, syncCliPin(before, "9.9.9"));

    expect(changed).toEqual(["npx --yes @docker-doctor/cli@9.9.9 . --verbose"]);
  });
});

test("the CI guide pins the CLI version in packages/docker-doctor/package.json", () => {
  const version = MANIFEST_VERSION.exec(fs.readFileSync(CLI_MANIFEST, "utf-8"))
    ?.groups?.version;

  expect(version).toBeDefined();

  expect(fs.readFileSync(CI_GUIDE, "utf-8")).toContain(
    `npx --yes @docker-doctor/cli@${version} . --verbose`
  );
});

test("the homepage copies the kit version in kits/docker-doctor/package.json", () => {
  const version = MANIFEST_VERSION.exec(fs.readFileSync(KIT_MANIFEST, "utf-8"))
    ?.groups?.version;

  expect(version).toBeDefined();

  expect(fs.readFileSync(HOMEPAGE_SANDBOXES, "utf-8")).toContain(
    `sbx run --kit docker.io/pungrumpy/docker-doctor-kit:${version} claude`
  );
});

test("the committed kit descriptor and docs match kits/docker-doctor/package.json", () => {
  const result = Bun.spawnSync(
    ["bun", path.join(ROOT, "scripts/sync-kit-spec.ts"), "--check"],
    { cwd: ROOT }
  );

  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
