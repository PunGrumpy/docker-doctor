import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensureGitignoreEntry } from "../src/agents/diagnostics-dir";
import { scaffoldActionWorkflow } from "../src/workflow-scaffold";

const ORIGINAL = "original\n";

const REFUSED =
  ".github/workflows/docker-doctor.yml points outside the project";

let temp = "";
let project = "";
let outside = "";
let workflows = "";
let workflow = "";
let gitignore = "";

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-contained-"));
  project = path.join(temp, "project");
  outside = path.join(temp, "outside");
  workflows = path.join(project, ".github", "workflows");
  workflow = path.join(workflows, "docker-doctor.yml");
  gitignore = path.join(project, ".gitignore");
  fs.mkdirSync(path.join(project, ".git"), { recursive: true });
  fs.mkdirSync(outside);
});

afterEach(() => {
  fs.rmSync(temp, { force: true, recursive: true });
});

// Accepts the overwrite, and counts how often it was asked.
const scaffold = async (rootDir = project) => {
  let asked = 0;

  const status = await scaffoldActionWorkflow({
    actionRef: "PunGrumpy/docker-doctor@v1",
    confirmOverwrite: async () => {
      asked += 1;

      return await Promise.resolve(true);
    },
    rootDir,
  });

  return { asked, status };
};

// The message the scaffold rejects with, or "" when it writes.
const scaffoldError = async (): Promise<string> => {
  try {
    await scaffold();

    return "";
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
};

describe("the workflow scaffold stays inside the repository", () => {
  test("a dangling link is refused and its target is not created", async () => {
    fs.mkdirSync(workflows, { recursive: true });
    fs.symlinkSync(path.join(outside, "new.yml"), workflow);

    expect(await scaffoldError()).toContain(REFUSED);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  test("a link to an existing file outside is refused and the file is unchanged", async () => {
    const target = path.join(outside, "live.yml");
    fs.writeFileSync(target, ORIGINAL);
    fs.mkdirSync(workflows, { recursive: true });
    fs.symlinkSync(target, workflow);

    expect(await scaffoldError()).toContain(REFUSED);
    expect(fs.readFileSync(target, "utf-8")).toBe(ORIGINAL);
  });

  test("a .github directory that links outside is refused and stays empty", async () => {
    fs.symlinkSync(outside, path.join(project, ".github"));

    expect(await scaffoldError()).toContain(REFUSED);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  test("a link inside the project asks before it overwrites the target", async () => {
    const target = path.join(project, "ci.yml");
    fs.writeFileSync(target, ORIGINAL);
    fs.mkdirSync(workflows, { recursive: true });
    fs.symlinkSync(target, workflow);

    expect(await scaffold()).toEqual({ asked: 1, status: "updated" });
    expect(fs.readFileSync(target, "utf-8")).toContain("name: Docker Doctor");
  });

  test("a scan of a subdirectory may follow a link that stays in the repository", async () => {
    const scanned = path.join(project, "services", "api");
    fs.mkdirSync(scanned, { recursive: true });
    fs.mkdirSync(path.join(project, "ci"));
    fs.symlinkSync("ci", path.join(project, ".github"));

    expect(await scaffold(scanned)).toEqual({ asked: 0, status: "created" });
    expect(fs.existsSync(workflow)).toBe(true);
  });

  test("a project opened through a link still gets its workflow", async () => {
    const link = path.join(temp, "link");
    fs.symlinkSync(project, link);

    expect(await scaffold(link)).toEqual({ asked: 0, status: "created" });
    expect(fs.existsSync(workflow)).toBe(true);
  });
});

describe("the .gitignore entry stays inside the project", () => {
  test("a .gitignore that links outside leaves its target unchanged", async () => {
    const target = path.join(outside, "ignore");
    fs.writeFileSync(target, ORIGINAL);
    fs.symlinkSync(target, gitignore);

    await ensureGitignoreEntry(project);

    expect(fs.readFileSync(target, "utf-8")).toBe(ORIGINAL);
  });

  test("a dangling .gitignore link does not create its target", async () => {
    fs.symlinkSync(path.join(outside, "ignore"), gitignore);

    await ensureGitignoreEntry(project);

    expect(fs.readdirSync(outside)).toEqual([]);
  });

  test("a .gitignore that links inside the project gets the entry", async () => {
    const target = path.join(project, "ignore");
    fs.writeFileSync(target, ORIGINAL);
    fs.symlinkSync(target, gitignore);

    await ensureGitignoreEntry(project);

    expect(fs.readFileSync(target, "utf-8")).toBe(
      `${ORIGINAL}.docker-doctor/\n`
    );
  });

  test("a plain or missing .gitignore gets the entry", async () => {
    await ensureGitignoreEntry(project);
    expect(fs.readFileSync(gitignore, "utf-8")).toBe(".docker-doctor/\n");

    fs.writeFileSync(gitignore, ORIGINAL);
    await ensureGitignoreEntry(project);
    expect(fs.readFileSync(gitignore, "utf-8")).toBe(
      `${ORIGINAL}.docker-doctor/\n`
    );
  });
});
