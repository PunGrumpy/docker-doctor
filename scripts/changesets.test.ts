import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A changeset that names an unknown package, or mixes the CLI with a package
// Changesets ignores, only fails in the Release workflow, after the merge.
// This runs the same planner on the pull request.
const ROOT = path.join(import.meta.dir, "..");
const CHANGESETS = path.join(ROOT, ".changeset");
const CLI = path.join(ROOT, "node_modules/@changesets/cli/bin.js");

// Git exports GIT_DIR and GIT_INDEX_FILE to the pre-commit hook that runs
// this test. With them, git here would write to the real repository.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
);

const git = (cwd: string, ...args: string[]): void => {
  const { exitCode, stderr } = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, env: cleanEnv, stderr: "pipe" }
  );

  if (exitCode !== 0) {
    throw new Error(stderr.toString());
  }
};

// `changeset status` compares with main, so the copy is a repository whose
// main has every package and none of the changesets.
const plan = (changesets: Record<string, string>) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-changesets-"));

  try {
    const manifests = [
      "package.json",
      "bun.lock",
      ".changeset/config.json",
      ...new Bun.Glob("{apps,kits,packages}/*/package.json").scanSync(ROOT),
    ];

    for (const file of manifests) {
      fs.mkdirSync(path.dirname(path.join(temp, file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(temp, file));
    }

    git(temp, "init", "--quiet", "--initial-branch=main");
    git(temp, "add", "--all");
    git(temp, "commit", "--quiet", "--no-verify", "--message", "x");

    for (const [name, content] of Object.entries(changesets)) {
      fs.writeFileSync(path.join(temp, ".changeset", name), content);
    }

    const { exitCode, stderr, stdout } = Bun.spawnSync(
      [process.execPath, CLI, "status"],
      { cwd: temp, env: cleanEnv, stderr: "pipe", stdout: "pipe" }
    );

    return { exitCode, output: `${stdout.toString()}${stderr.toString()}` };
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
};

const changeset = (...packages: string[]): string =>
  [
    "---",
    ...packages.map((name) => `"${name}": patch`),
    "---",
    "",
    "Text.",
    "",
  ].join("\n");

test("Release can plan a version from the changesets in this repository", () => {
  const names = fs
    .readdirSync(CHANGESETS)
    .filter((file) => file.endsWith(".md") && file !== "README.md");

  const { exitCode, output } = plan(
    Object.fromEntries(
      names.map((name) => [
        name,
        fs.readFileSync(path.join(CHANGESETS, name), "utf-8"),
      ])
    )
  );

  expect(output).toContain("Packages to be bumped");
  expect(exitCode).toBe(0);
});

test.each([
  ["an unknown package", changeset("docker-doctor")],
  [
    "the CLI together with a package Changesets ignores",
    changeset("@docker-doctor/cli", "@docker-doctor/core"),
  ],
  ["no package", "Text.\n"],
])("a changeset that names %s is refused", (_, content) => {
  expect(plan({ "a.md": content }).exitCode).not.toBe(0);
});

test("a changeset that names the CLI is planned", () => {
  const { exitCode, output } = plan({
    "a.md": changeset("@docker-doctor/cli"),
  });

  expect(output).toContain("@docker-doctor/cli");
  expect(exitCode).toBe(0);
});
