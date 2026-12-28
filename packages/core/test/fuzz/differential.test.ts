import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const CORE = path.resolve(import.meta.dirname, "../..");
const DIFFERENTIAL = path.join(import.meta.dirname, "differential.ts");

const TIMEOUT_MS = 60_000;

setDefaultTimeout(TIMEOUT_MS);

const run = (...args: string[]) => {
  const { exitCode, stderr, stdout } = Bun.spawnSync(
    [process.execPath, DIFFERENTIAL, ...args],
    { cwd: CORE, timeout: TIMEOUT_MS }
  );

  return { exitCode, output: `${stdout.toString()}${stderr.toString()}` };
};

const urlOf = (file: string): string =>
  JSON.stringify(pathToFileURL(path.join(CORE, "src", file)).href);

// Each one is the engine as it is, with one function broken.
const BROKEN_BUILDS = {
  "crashes on Compose": `export const readComposeFile = () => {
    throw new TypeError("broken");
  };`,
  "gives each finding twice": `export const runDockerfileRules = (...args) =>
    core.runDockerfileRules(...args).flatMap((it) => [it, it]);`,
};

let root = "";

const folderOf = (build: string): string => path.join(root, build);

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "docker-doctor-differential-"));

  for (const [build, broken] of Object.entries(BROKEN_BUILDS)) {
    const source = path.join(folderOf(build), "src");

    mkdirSync(path.join(source, "project-info"), { recursive: true });
    writeFileSync(
      path.join(source, "index.ts"),
      `import * as core from ${urlOf("index.ts")};
export * from ${urlOf("index.ts")};
${broken}\n`
    );
    writeFileSync(
      path.join(source, "project-info/ignore.ts"),
      `export * from ${urlOf("project-info/ignore.ts")};\n`
    );
  }
});

afterAll(() => {
  rmSync(root, { force: true, recursive: true });
});

describe("the differential", () => {
  test("finds nothing between a build and itself", () => {
    expect(run(CORE, CORE, "1", "20").output).toContain(", 0 groups");
  });

  test("names the files on which one build throws", () => {
    const { output } = run(CORE, folderOf("crashes on Compose"), "1", "20");

    expect(output).toMatch(/^gained threw \(mounts\): /mu);
    expect(output).toContain("threw TypeError compose.yaml");
  });

  test("says nothing of a file on which both builds throw alike", () => {
    const build = folderOf("crashes on Compose");

    expect(run(build, build, "1", "20").output).toContain(", 0 groups");
  });

  test("counts the findings of one rule on one line", () => {
    const build = folderOf("gives each finding twice");

    expect(run(CORE, build, "1", "20").output).toMatch(
      /^gained docker-doctor\/\S+ \(dockerfile\): /mu
    );
    expect(run(build, CORE, "1", "20").output).toMatch(
      /^lost docker-doctor\/\S+ \(dockerfile\): /mu
    );
  });

  test.each([[[]], [[CORE]], [["", ""]], [["", CORE]]])(
    "refuses to compare the folders %j",
    (folders) => {
      const { exitCode, output } = run(...folders);

      expect(exitCode).not.toBe(0);
      expect(output).toContain("Name two packages/core folders");
    }
  );

  test("refuses a last input that no number can name", () => {
    const { exitCode, output } = run(CORE, CORE, "1", "3", "9007199254740991");

    expect(exitCode).not.toBe(0);
    expect(output).toContain("is not a whole number");
  });
});
