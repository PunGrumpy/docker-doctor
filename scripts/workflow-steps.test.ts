import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the shell of single workflow steps in a throwaway repository, with
// stand-ins for the tools that reach a registry, so the tests can assert an
// exit code without a GitHub runner.
const ROOT = path.join(import.meta.dir, "..");
const WORKFLOWS = path.join(ROOT, ".github/workflows");

const indentOf = (line: string): number => line.search(/\S/u);

// The block scalar that follows `key: |` or `key: >-` in the list item that
// starts with `- name: <name>`.
const blockOf = (file: string, name: string, key: string): string => {
  const lines = fs
    .readFileSync(path.join(WORKFLOWS, file), "utf-8")
    .split("\n");

  const item = lines.findIndex((line) => line.trim() === `- name: ${name}`);

  const start = lines.findIndex(
    (line, index) => index > item && line.trim().startsWith(`${key}: `)
  );

  if (item === -1 || start === -1) {
    throw new Error(`${file} has no ${key} for the step "${name}"`);
  }

  const end = lines.findIndex(
    (line, index) =>
      index > start && line !== "" && indentOf(line) <= indentOf(lines[start])
  );

  const body = lines.slice(start + 1, end === -1 ? undefined : end);
  const indent = indentOf(body[0]);

  return body.map((line) => line.slice(indent)).join("\n");
};

// Git exports GIT_DIR and GIT_INDEX_FILE to the pre-commit hook that runs
// these tests. With them, git here would write to the real repository.
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))
);

let temp = "";
let repo = "";
let bin = "";

const git = (...args: string[]): string => {
  const { exitCode, stderr, stdout } = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd: repo, env: cleanEnv, stderr: "pipe", stdout: "pipe" }
  );

  if (exitCode !== 0) {
    throw new Error(stderr.toString());
  }

  return stdout.toString().trim();
};

const write = (file: string, content: string): void => {
  const target = path.join(repo, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const commit = (): string => {
  git("add", "--all");
  git("commit", "--quiet", "--allow-empty", "--message", "x");

  return git("rev-parse", "HEAD");
};

const standIn = (tool: string, script: string): void => {
  fs.writeFileSync(path.join(bin, tool), `#!/bin/bash\n${script}\n`, {
    mode: 0o755,
  });
};

// `bash -e` is what the runner uses for a step that names no shell.
const run = (script: string, env: Record<string, string> = {}) => {
  const output = path.join(temp, "github-output");
  fs.writeFileSync(output, "");

  const { exitCode, stdout } = Bun.spawnSync(["bash", "-e", "-c", script], {
    cwd: repo,
    env: {
      ...cleanEnv,
      GITHUB_OUTPUT: output,
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      RUNNER_TEMP: temp,
      ...env,
    },
    stderr: "pipe",
    stdout: "pipe",
  });

  return {
    exitCode,
    outputs: fs.readFileSync(output, "utf-8"),
    stdout: stdout.toString(),
  };
};

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-workflow-"));
  repo = path.join(temp, "repo");
  bin = path.join(temp, "bin");
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  git("init", "--quiet", "--initial-branch=main");
  git("remote", "add", "origin", repo);
});

afterEach(() => {
  fs.rmSync(temp, { force: true, recursive: true });
});

const GUARDS = [
  {
    file: "verify-changesets.yml",
    pkg: "@docker-doctor/cli",
    shipped: "packages/core/src/a.ts",
    step: "Require a changeset for @docker-doctor/cli changes",
  },
  {
    file: "kit-push.yml",
    pkg: "docker-doctor-kit",
    shipped: "kits/docker-doctor/a.txt",
    step: "Require a changeset when the kit changes",
  },
];

describe.skipIf(process.platform === "win32").each(GUARDS)(
  "the changeset guard in $file",
  ({ file, pkg, shipped, step }) => {
    const guard = (files: Record<string, string>): number => {
      write("kits/docker-doctor/package.json", '{ "version": "1.0.0" }');
      write(".changeset/old.md", `---\n"${pkg}": patch\n---\n\nOld.\n`);
      const base = commit();

      for (const [name, content] of Object.entries(files)) {
        write(name, content);
      }

      commit();

      return run(blockOf(file, step, "run"), {
        BASE_SHA: base,
        KIT_DIR: "./kits/docker-doctor",
      }).exitCode;
    };

    test.each([
      ["plain.md", `"${pkg}"`],
      ["single-quotes.md", `'${pkg}'`],
      ["two words.md", `"${pkg}"`],
      ["ไทย.md", `"${pkg}"`],
      ["$(false);*.md", `"${pkg}"`],
    ])("accepts the changeset %s that names %s", (name, key) => {
      const changeset = `---\n${key}: patch\n---\n\nText.\n`;

      expect(guard({ [`.changeset/${name}`]: changeset, [shipped]: "x" })).toBe(
        0
      );
    });

    test("refuses a change with no changeset of its own", () => {
      expect(guard({ [shipped]: "x" })).toBe(1);
    });

    test("refuses a changeset that names another package", () => {
      const changeset = '---\n"web": patch\n---\n\nText.\n';

      expect(guard({ ".changeset/a b.md": changeset, [shipped]: "x" })).toBe(1);
    });

    test("asks for nothing when no shipped file changed", () => {
      expect(guard({ "README.md": "x" })).toBe(0);
    });
  }
);

describe.skipIf(process.platform === "win32")("the Format job", () => {
  const RULES = "apps/web/content/docs/reference/rules";

  // Stands in for the generators: the pages exist as they write them.
  const format = (committed: string[], generated: string[]): number => {
    for (const page of committed) {
      write(`${RULES}/${page}`, "page\n");
    }

    write("kits/docker-doctor/docker-doctor.yaml", "x\n");
    write("packages/docker-doctor/THIRD-PARTY-LICENSES.md", "x\n");
    commit();

    const writes = generated.map((page) => `echo page > ${RULES}/${page}`);
    standIn(
      "bun",
      `[ "$2" = docs:rules ] || exit 0\nrm ${RULES}/*\n${writes.join("\n")}`
    );

    return run(blockOf("code-quality.yml", "Format", "command")).exitCode;
  };

  test("passes when the committed pages are the generated ones", () => {
    expect(format(["a.mdx", "b.mdx"], ["a.mdx", "b.mdx"])).toBe(0);
  });

  test("fails when a generated page is not committed", () => {
    expect(format(["a.mdx"], ["a.mdx", "b.mdx"])).toBe(1);
  });

  test("fails when the page of a removed rule is still committed", () => {
    expect(format(["a.mdx", "b.mdx"], ["a.mdx"])).toBe(1);
  });
});

// `onHub` maps each tag on Docker Hub to the minute it was pushed.
const plan = (tag: string, onMain: string, onHub: Record<string, string>) => {
  write("kits/docker-doctor/package.json", `{ "version": "${onMain}" }`);
  commit();

  const cases = Object.entries(onHub).map(
    ([name, minute]) =>
      `*/tags/${name}) echo '{"tag_last_pushed":"2026-01-01T00:${minute}:00Z"}' > "$3"; printf 200;;`
  );

  standIn(
    "curl",
    `case "\${@: -1}" in\n${cases.join("\n")}\n*) printf 404;;\nesac`
  );

  return run(blockOf("kit-push.yml", "Decide what to push", "run"), {
    EVENT: "push",
    FORCE: "",
    KIT_REPO: "docker.io/o/kit",
    TAG: tag,
    WANT_LATEST: "",
  }).outputs;
};

const rollBack = (inspect: string): number => {
  standIn("docker", `[ "$3" = create ] && exit 0\n${inspect}`);

  return run(blockOf("kit-push.yml", "Point latest at the chosen tag", "run"), {
    FROM: "0.1.14",
    KIT_REPO: "docker.io/o/kit",
  }).exitCode;
};

// The step reads push times with GNU date, as ubuntu-latest has it.
describe.skipIf(process.platform !== "linux")("Kit Push", () => {
  test("a new version moves latest", () => {
    const outputs = plan("0.2.0", "0.2.0", { "0.1.0": "01", latest: "01" });

    expect(outputs).toContain("push_version=true");
    expect(outputs).toContain("push_latest=true");
  });

  test("a re-run of an old release leaves latest on the newer kit", () => {
    const outputs = plan("0.2.0", "0.3.0", { "0.3.0": "05", latest: "05" });

    expect(outputs).toContain("push_version=true");
    expect(outputs).toContain("push_latest=false");
  });

  test("a release still moves latest when the next one is not out yet", () => {
    const outputs = plan("0.2.0", "0.3.0", { "0.1.0": "01", latest: "01" });

    expect(outputs).toContain("push_latest=true");
  });

  test("a rollback passes when both tags serve the same manifest", () => {
    expect(rollBack("echo same")).toBe(0);
  });

  test("a rollback fails when latest serves another manifest", () => {
    expect(rollBack('echo "$5"')).not.toBe(0);
  });

  test("a rollback fails when neither manifest can be read", () => {
    expect(rollBack("exit 1")).not.toBe(0);
  });
});

describe("every workflow and the action", () => {
  const files = [
    path.join(ROOT, "action.yml"),
    ...fs.readdirSync(WORKFLOWS).map((file) => path.join(WORKFLOWS, file)),
  ].map((file): [string, string[]] => [
    path.basename(file),
    fs.readFileSync(file, "utf-8").split("\n"),
  ]);

  test.each(files)("%s pins each action to a commit", (_, lines) => {
    const loose = lines.filter(
      (line) =>
        /^(?:- )?uses:/u.test(line.trimStart()) &&
        !line.endsWith("uses: ./") &&
        !/@[\da-f]{40} # v\d/u.test(line)
    );

    expect(loose).toEqual([]);
  });

  // An expression is pasted into the script before the shell reads it, so a
  // branch name or a title in one would run. A value goes through env.
  test.each(files)("%s puts no expression into a script", (_, lines) => {
    let scriptIndent = -1;
    const pasted: string[] = [];

    for (const line of lines) {
      if (line.trim() !== "" && indentOf(line) <= scriptIndent) {
        scriptIndent = -1;
      }

      if (/^\s*(?:- )?(?:run|script): /u.test(line)) {
        scriptIndent = indentOf(line);
      }

      if (scriptIndent !== -1 && /\$\{\{(?! matrix\.)/u.test(line)) {
        pasted.push(line.trim());
      }
    }

    expect(pasted).toEqual([]);
  });

  test.each(files)("%s never gives a fork our token", (_, lines) => {
    const keys = new Set(lines.map((line) => line.trim()));

    expect(keys).not.toContain("pull_request_target:");
    expect(keys).not.toContain("workflow_run:");
  });
});
