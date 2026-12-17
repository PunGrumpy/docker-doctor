import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { discoverProject } from "../src/project-info/discover";

// Docker's .dockerignore disregards leading and trailing slashes, and a
// pattern naming a directory excludes everything under it:
// https://docs.docker.com/build/concepts/context/#syntax
const canTestPermissions =
  process.platform !== "win32" && process.getuid?.() !== 0;

const FILES = [
  "Dockerfile",
  "vendor/Dockerfile",
  "vendor/lib/Dockerfile",
  "app/Dockerfile",
  "app/vendor/Dockerfile",
  "examples/Dockerfile",
  "examples/sub/Dockerfile",
  "app/examples/sub/Dockerfile",
] as const;

const discoverWith = async (
  ignoreFiles: readonly string[]
): Promise<readonly string[]> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-ignore-spelling-"));

  try {
    for (const file of FILES) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "FROM node:22-alpine\n");
    }

    const project = await discoverProject(root, {
      ignoreFiles: [...ignoreFiles],
    });

    return project.dockerfiles;
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

const ROOT_VENDOR_IGNORED = FILES.filter((file) => !file.startsWith("vendor/"));

const SPELLING_CASES = [
  { kept: ROOT_VENDOR_IGNORED, pattern: "vendor" },
  { kept: ROOT_VENDOR_IGNORED, pattern: "/vendor" },
  { kept: ROOT_VENDOR_IGNORED, pattern: "/vendor/" },
  { kept: ROOT_VENDOR_IGNORED, pattern: "./vendor" },
  { kept: ROOT_VENDOR_IGNORED, pattern: "vendor/" },
  {
    kept: FILES.filter((file) => !file.includes("examples/")),
    pattern: "**/examples",
  },
  {
    kept: FILES.filter((file) => file !== "examples/Dockerfile"),
    pattern: "examples/*",
  },
  { kept: [], pattern: "**/Dockerfile" },
];

describe("ignore.files directory spellings", () => {
  test.each(SPELLING_CASES)("$pattern", async ({ kept, pattern }) => {
    expect(await discoverWith([pattern])).toEqual([...kept].toSorted());
  });

  // The walk reports an unreadable directory when it opens it, so an empty
  // list proves the ignored directory was pruned, not read.
  test.skipIf(!canTestPermissions).each(["vendor", "/vendor", "**/vendor"])(
    "%s prunes the directory before reading it",
    async (pattern) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-ignore-prune-"));
      const locked = path.join(root, "vendor", "locked");

      try {
        fs.mkdirSync(locked, { recursive: true });
        fs.writeFileSync(path.join(root, "Dockerfile"), "FROM alpine\n");
        fs.chmodSync(locked, 0o000);
        const skipped: string[] = [];

        const project = await discoverProject(root, {
          ignoreFiles: [pattern],
          onSkippedDirectory: (dir) => {
            skipped.push(dir);
          },
        });

        expect(project.dockerfiles).toEqual(["Dockerfile"]);
        expect(skipped).toEqual([]);
      } finally {
        fs.chmodSync(locked, 0o700);
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );
});
