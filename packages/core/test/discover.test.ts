import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { discoverProject } from "../src/project-info/discover";
import { createIgnoreMatcher } from "../src/project-info/ignore";

// Enough breadth and depth that a concurrent walk interleaves subtrees.
const DIRS = [
  "zeta",
  "alpha/nested",
  "mid",
  "beta/deep/deeper",
  "gamma",
  "delta",
  "epsilon/inner",
  "omega",
];

// chmod 000 does not stop root, and Windows has no POSIX modes.
const canTestPermissions =
  process.platform !== "win32" && process.getuid?.() !== 0;

const writeDockerfiles = (root: string, files: readonly string[]): void => {
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), "FROM node:22-alpine\n");
  }
};

const makeProject = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));

  for (const dir of DIRS) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(
      path.join(root, dir, "Dockerfile"),
      "FROM node:22-alpine\n"
    );
    fs.writeFileSync(
      path.join(root, dir, "compose.yaml"),
      "services:\n  web:\n    image: nginx:1.27\n"
    );
    fs.writeFileSync(path.join(root, dir, ".dockerignore"), "node_modules\n");
  }

  return {
    cleanup: () => {
      fs.rmSync(root, { force: true, recursive: true });
    },
    root,
  };
};

describe("discoverProject", () => {
  test("returns each file list in sorted order", async () => {
    const { root, cleanup } = makeProject();

    try {
      const project = await discoverProject(root);

      const dockerignores = project.dockerignores ?? [];

      expect(project.dockerfiles).toEqual(project.dockerfiles.toSorted());
      expect(project.composeFiles).toEqual(project.composeFiles.toSorted());
      expect(dockerignores).toEqual(dockerignores.toSorted());
      expect(project.dockerfiles).toHaveLength(DIRS.length);
    } finally {
      cleanup();
    }
  });

  test("repeated scans of an unchanged project are identical", async () => {
    const { root, cleanup } = makeProject();

    try {
      const first = await discoverProject(root);
      const second = await discoverProject(root);

      expect(second).toEqual(first);
    } finally {
      cleanup();
    }
  });

  test("ignoreFiles excludes matches from every file list", async () => {
    const { root, cleanup } = makeProject();

    try {
      const project = await discoverProject(root, {
        ignoreFiles: ["alpha/**", "**/compose.yaml"],
      });

      expect(project.dockerfiles.some((f) => f.startsWith("alpha/"))).toBe(
        false
      );
      expect(project.dockerfiles).toHaveLength(DIRS.length - 1);
      expect(project.composeFiles).toEqual([]);
      expect(
        (project.dockerignores ?? []).some((f) => f.startsWith("alpha/"))
      ).toBe(false);

      const pruned = await discoverProject(root, { ignoreFiles: ["alpha/**"] });
      expect(pruned.dockerfiles).toHaveLength(DIRS.length - 1);
    } finally {
      cleanup();
    }
  });

  test("classifies <name>.dockerignore as an ignore file, not a Dockerfile", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));

    try {
      fs.writeFileSync(path.join(root, "Dockerfile"), "FROM node:22-alpine\n");
      fs.writeFileSync(
        path.join(root, "Dockerfile.dockerignore"),
        "node_modules\n"
      );

      const project = await discoverProject(root);

      expect(project.dockerfiles).toEqual(["Dockerfile"]);
      expect(project.dockerignores ?? []).toContain("Dockerfile.dockerignore");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("returns POSIX-separated relative paths", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));

    try {
      fs.mkdirSync(path.join(root, "svc", "api"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "svc", "api", "Dockerfile"),
        "FROM node:22-alpine\n"
      );

      const project = await discoverProject(root);

      expect(project.dockerfiles).toEqual(["svc/api/Dockerfile"]);
      expect(project.dockerfiles.some((f) => f.includes("\\"))).toBe(false);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("never enters pruned directories", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));

    try {
      for (const dir of [
        "node_modules/pkg",
        ".venv/lib",
        "coverage",
        ".next/standalone",
        "build",
      ]) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
        fs.writeFileSync(
          path.join(root, dir, "Dockerfile"),
          "FROM node:22-alpine\n"
        );
      }

      const project = await discoverProject(root);

      // `build/` is scanned on purpose: projects keep real Dockerfiles there.
      expect(project.dockerfiles).toEqual(["build/Dockerfile"]);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  // The walk reports an unreadable directory through onSkippedDirectory when
  // it tries to open it. With one inside the ignored tree, an empty list
  // proves the walk never opened the tree.
  test.skipIf(!canTestPermissions)(
    "a pattern ending in /** prunes the directory before reading it",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));
      const locked = path.join(root, "examples", "locked");

      try {
        writeDockerfiles(root, ["Dockerfile", "examples/sub/Dockerfile"]);
        fs.mkdirSync(locked);
        fs.chmodSync(locked, 0o000);

        const skipped: string[] = [];

        const project = await discoverProject(root, {
          ignoreFiles: ["examples/**"],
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

  test.skipIf(!canTestPermissions)(
    "**/vendor/** prunes a nested vendor directory",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));
      const locked = path.join(root, "a", "vendor", "locked");

      try {
        writeDockerfiles(root, ["a/Dockerfile", "a/vendor/Dockerfile"]);
        fs.mkdirSync(locked);
        fs.chmodSync(locked, 0o000);

        const skipped: string[] = [];

        const project = await discoverProject(root, {
          ignoreFiles: ["**/vendor/**"],
          onSkippedDirectory: (dir) => {
            skipped.push(dir);
          },
        });

        expect(project.dockerfiles).toEqual(["a/Dockerfile"]);
        expect(skipped).toEqual([]);
      } finally {
        fs.chmodSync(locked, 0o700);
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );

  test.skipIf(!canTestPermissions)(
    "skips an unreadable subdirectory and reports it",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));
      const locked = path.join(root, "locked");

      try {
        writeDockerfiles(root, ["ok/Dockerfile", "locked/Dockerfile"]);
        fs.chmodSync(locked, 0o000);
        const skipped: string[] = [];

        const project = await discoverProject(root, {
          onSkippedDirectory: (dir) => {
            skipped.push(dir);
          },
        });

        expect(project.dockerfiles).toEqual(["ok/Dockerfile"]);
        expect(skipped).toEqual(["locked"]);

        // A pruned directory is never opened, so it is not reported either.
        skipped.length = 0;
        await discoverProject(root, {
          ignoreFiles: ["locked/**"],
          onSkippedDirectory: (dir) => {
            skipped.push(dir);
          },
        });
        expect(skipped).toEqual([]);
      } finally {
        fs.chmodSync(locked, 0o700);
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );

  test.skipIf(!canTestPermissions)(
    "an unreadable scan root still throws",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));

      try {
        writeDockerfiles(root, ["Dockerfile"]);
        fs.chmodSync(root, 0o000);

        let rejected = false;

        try {
          await discoverProject(root);
        } catch {
          rejected = true;
        }

        expect(rejected).toBe(true);
      } finally {
        fs.chmodSync(root, 0o700);
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );

  const directoryPatternCases = [
    { patterns: ["vendor/", "build/"] },
    { patterns: ["./vendor/**", "./build/"] },
  ];

  test.each(directoryPatternCases)(
    "$patterns ignores the whole directories",
    async ({ patterns }) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));

      try {
        writeDockerfiles(root, [
          "app/Dockerfile",
          "build/Dockerfile",
          "vendor/lib/Dockerfile",
        ]);

        const project = await discoverProject(root, { ignoreFiles: patterns });

        expect(project.dockerfiles).toEqual(["app/Dockerfile"]);
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );

  test.skipIf(!canTestPermissions)(
    "a pattern ending in / prunes the directory before reading it",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));
      const locked = path.join(root, "vendor", "locked");

      try {
        writeDockerfiles(root, ["Dockerfile", "vendor/Dockerfile"]);
        fs.mkdirSync(locked);
        fs.chmodSync(locked, 0o000);
        const skipped: string[] = [];

        const project = await discoverProject(root, {
          ignoreFiles: ["vendor/"],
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

  test("examples/* ignores direct children only and does not prune", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));

    try {
      writeDockerfiles(root, [
        "examples/Dockerfile",
        "examples/sub/Dockerfile",
      ]);

      const project = await discoverProject(root, {
        ignoreFiles: ["examples/*"],
      });

      expect(project.dockerfiles).toEqual(["examples/sub/Dockerfile"]);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "does not traverse symlinked directories and does not hang on a symlink cycle",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));

      try {
        fs.writeFileSync(
          path.join(root, "Dockerfile"),
          "FROM node:22-alpine\n"
        );
        fs.symlinkSync(root, path.join(root, "loop"));

        const project = await discoverProject(root);

        expect(project.dockerfiles).toEqual(["Dockerfile"]);
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );

  test.skipIf(process.platform === "win32")(
    "reads a symlinked Dockerfile through the link",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-discover-"));

      try {
        fs.mkdirSync(path.join(root, "ok"));
        fs.writeFileSync(
          path.join(root, "ok", "Dockerfile"),
          "FROM node:22-alpine\n"
        );
        fs.symlinkSync("ok/Dockerfile", path.join(root, "Dockerfile.link"));

        const project = await discoverProject(root);

        expect(project.dockerfiles).toEqual([
          "Dockerfile.link",
          "ok/Dockerfile",
        ]);
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );
});

describe("createIgnoreMatcher", () => {
  test("supports the documented glob subset", () => {
    const matches = createIgnoreMatcher([
      "examples/**/Dockerfile",
      "*.dockerfile",
      "services/?/compose.yml",
    ]);

    expect(matches("examples/Dockerfile")).toBe(true);
    expect(matches("examples/a/b/Dockerfile")).toBe(true);
    expect(matches("other/Dockerfile")).toBe(false);
    expect(matches("api.dockerfile")).toBe(true);
    // `*` stays within one path segment.
    expect(matches("nested/api.dockerfile")).toBe(false);
    expect(matches("services/a/compose.yml")).toBe(true);
    expect(matches("services/ab/compose.yml")).toBe(false);
  });

  test("no patterns matches nothing", () => {
    expect(createIgnoreMatcher()("Dockerfile")).toBe(false);
    expect(createIgnoreMatcher([])("Dockerfile")).toBe(false);
  });
});
