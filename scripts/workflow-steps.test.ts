import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  commandsOf,
  expand,
  isExact,
  isPath,
  managerWords,
  neverFetches,
  packageOf,
  packagesInstalledBy,
  packagesRunBy,
  readCommands,
} from "./shell-commands";
import type { ScriptCommand } from "./shell-commands";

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

interface YamlFields {
  dependencies?: unknown;
  devDependencies?: unknown;
  env?: unknown;
  jobs?: unknown;
  name?: unknown;
  on?: unknown;
  "persist-credentials"?: unknown;
  run?: unknown;
  runs?: unknown;
  steps?: unknown;
  uses?: unknown;
  with?: unknown;
}

const isFields = (value: unknown): value is YamlFields =>
  typeof value === "object" && value !== null;

const readYaml = (source: string): YamlFields => {
  const parsed: unknown = Bun.YAML.parse(source);

  if (!isFields(parsed)) {
    throw new Error("the YAML is not a map");
  }

  return parsed;
};

const isString = (value: unknown): value is string => typeof value === "string";

const isContent = (line: string): boolean => /^\s*[^\s#]/u.test(line);

// The lines of a map or a list that belong to the key at `parent`, as indexes.
const childLines = (lines: string[], parent: number): number[] => {
  const first = lines.findIndex(
    (line, index) => index > parent && isContent(line)
  );

  if (parent === -1 || first === -1) {
    return [];
  }

  const indent = indentOf(lines[first]);

  const end = lines.findIndex(
    (line, index) => index > first && isContent(line) && indentOf(line) < indent
  );

  return lines
    .slice(0, end === -1 ? undefined : end)
    .flatMap((line, index) =>
      index >= first && isContent(line) && indentOf(line) === indent
        ? [index]
        : []
    );
};

const keyLine = (lines: string[], parent: number, key: string): number =>
  childLines(lines, parent).find((index) =>
    lines[index].trim().replaceAll(/["']/gu, "").startsWith(`${key}:`)
  ) ?? -1;

interface Step {
  /** The `env` of the workflow, the job and the step. */
  env: Record<string, string>;
  fields: YamlFields;
  file: string;
  job: string;
  /** The first line of the step, or -1 when its YAML has another layout. */
  line: number;
  lines: string[];
  name: string;
}

// A step with no name goes by its action.
const stepName = ({ name, uses }: YamlFields): string => {
  if (isString(name)) {
    return name;
  }

  return isString(uses) ? uses.split("@")[0] : "run";
};

// The closest `env` wins, as in GitHub.
const envOf = (...parents: unknown[]): Record<string, string> =>
  Object.fromEntries(
    parents
      .flatMap((parent) =>
        isFields(parent) && isFields(parent.env)
          ? Object.entries<unknown>({ ...parent.env })
          : []
      )
      .map(([name, value]) => [name, String(value)])
  );

const readSteps = (
  file: string,
  lines: string[],
  workflow: YamlFields,
  [job, parent, parentLine]: [job: string, parent: unknown, line: number]
): Step[] => {
  const steps = isFields(parent) ? parent.steps : [];

  const items = childLines(lines, keyLine(lines, parentLine, "steps")).filter(
    (index) => lines[index].trimStart().startsWith("-")
  );

  return Array.isArray(steps)
    ? steps.filter(isFields).map((fields, index) => ({
        env: envOf(workflow, parent, fields),
        fields,
        file,
        job,
        line: items[index] ?? -1,
        lines,
        name: stepName(fields),
      }))
    : [];
};

// The steps of an action are under `runs`, those of a workflow under each job.
const stepsOf = (file: string, source: string): Step[] => {
  const lines = source.split("\n");
  const content = readYaml(source);

  const topLine = (key: string): number =>
    lines.findIndex((line) => line.startsWith(`${key}:`));

  const jobFields = isFields(content.jobs)
    ? Object.entries<unknown>({ ...content.jobs })
    : [];

  return [
    ...readSteps(file, lines, content, ["", content.runs, topLine("runs")]),
    ...jobFields.flatMap(([job, fields]) =>
      readSteps(file, lines, content, [
        job,
        fields,
        keyLine(lines, topLine("jobs"), job),
      ])
    ),
  ];
};

// `a.yml:12, job "build", step "Checkout"`, at the first line of the step that
// holds the text.
const placeOf = (step: Step, text: string): string => {
  const { file, job, line, lines, name } = step;

  const found = lines.findIndex(
    (content, index) =>
      index >= line && isContent(content) && content.includes(text)
  );

  const at = line === -1 ? "" : `:${Math.max(found, line) + 1}`;

  const inJob = job === "" ? "" : `job "${job}", `;

  return `${file}${at}, ${inJob}step "${name}"`;
};

// GitHub takes one event, a list of events, or a map from events to filters.
const triggersOf = (source: string): string[] => {
  const workflow = readYaml(source);

  if (Array.isArray(workflow.on)) {
    return workflow.on.map(String);
  }

  return isFields(workflow.on)
    ? Object.keys(workflow.on)
    : [String(workflow.on)];
};

// These run with our secrets on an event that a fork can cause.
const FORK_TRIGGERS = ["pull_request_target", "workflow_run"];

const forkTriggerProblems = (file: string, source: string): string[] => {
  const triggers = triggersOf(source);
  const lines = source.split("\n");

  return FORK_TRIGGERS.flatMap((trigger) => {
    const line = lines.findIndex(
      (text) => isContent(text) && text.includes(trigger)
    );

    return triggers.includes(trigger)
      ? [
          `${file}:${line + 1} runs on ${trigger}, which gives our secrets to an event that a fork can cause. Use pull_request.`,
        ]
      : [];
  });
};

// The checkouts that leave the job token in the git config, one entry for each.
const TOKEN_CHECKOUTS = [
  // It pushes the release tags.
  { file: "action-tag.yml", job: "tag", step: "actions/checkout" },
];

const keepsToken = ({ fields: { uses, with: inputs } }: Step): boolean =>
  /^actions\/checkout@/iu.test(String(uses)) &&
  !(isFields(inputs) && String(inputs["persist-credentials"]) === "false");

const tokenProblems = (
  file: string,
  source: string,
  listed = TOKEN_CHECKOUTS
): string[] => {
  const kept = stepsOf(file, source).filter(keepsToken);
  const unused = listed.filter((entry) => entry.file === file);

  const problems = kept.flatMap((step) => {
    const entry = unused.findIndex(
      (listing) => listing.job === step.job && listing.step === step.name
    );

    if (entry !== -1) {
      unused.splice(entry, 1);

      return [];
    }

    return [
      `${placeOf(step, "uses:")} keeps the job token in the git config, where each later step can read it. Set persist-credentials: false. If the job pushes, add the checkout to TOKEN_CHECKOUTS in scripts/workflow-steps.test.ts.`,
    ];
  });

  return [
    ...problems,
    ...unused.map(
      ({ job, step }) =>
        `${file}, job "${job}", step "${step}" is in TOKEN_CHECKOUTS, but no such checkout keeps the token. Take persist-credentials: false off it if the job pushes, or take it off the list.`
    ),
  ];
};

const readManifest = (folder: string): YamlFields => {
  const file = path.join(ROOT, folder, "package.json");

  return fs.existsSync(file) ? readYaml(fs.readFileSync(file, "utf-8")) : {};
};

// The packages whose version bun.lock fixes.
const LOCKED = new Set(
  [
    ".",
    ...["apps", "kits", "packages"].flatMap((parent) =>
      fs
        .readdirSync(path.join(ROOT, parent))
        .map((folder) => path.join(parent, folder))
    ),
  ]
    .map(readManifest)
    .flatMap(({ dependencies, devDependencies }) =>
      [dependencies, devDependencies].filter(isFields).flatMap(Object.keys)
    )
);

// The packages whose version is not in the workflow, one entry for each step.
const CHOSEN_VERSIONS = [
  // The workflow that uses the action picks the version.
  {
    file: "action.yml",
    spec: `@docker-doctor/cli@\${INPUT_VERSION}`,
    step: "Scan with Docker Doctor",
  },
];

// `$RUNNER_TEMP/foo`, but not `$SCOPE/foo@latest`.
const isInVariableFolder = (spec: string): boolean =>
  /^\$(?:\w+|\{\w+\})\//u.test(spec) &&
  !spec.slice(spec.lastIndexOf("/")).includes("@");

// What is wrong with each package that the command takes from npm, with the
// spec as it is written.
const looseSpecs = ({
  variables,
  words,
}: ScriptCommand): [spec: string, problem: string][] => {
  // `npm install foo` and `pnpm dlx foo` do not read our lockfile. `npx foo`
  // runs the installed one.
  const readsLockfile = managerWords(words)[1] !== "dlx";

  const started = neverFetches(words) ? [] : packagesRunBy(words);

  const taken = [
    ...started.map((spec) => ({ isLockable: readsLockfile, spec })),
    ...packagesInstalledBy(words).map((spec) => ({ isLockable: false, spec })),
  ];

  return taken.flatMap(({ isLockable, spec }): [string, string][] => {
    const { texts, unknown } = expand(spec, variables);

    const loose = texts.find(
      (text) =>
        !(
          isExact(text) ||
          isPath(text) ||
          (isLockable && LOCKED.has(packageOf(text)))
        )
    );

    if (loose !== undefined) {
      const value = loose === spec ? "" : `, which can be ${loose},`;

      return [
        [
          spec,
          `takes ${spec}${value} from npm, which can be another version on each run. Write an exact version, as in name@1.2.3.`,
        ],
      ];
    }

    if (unknown.length === 0 || isInVariableFolder(spec)) {
      return [];
    }

    const [name] = unknown;

    return [
      [
        spec,
        name === ""
          ? `takes ${spec} from npm, which can be another version on each run. Write an exact version, as in name@1.2.3.`
          : `takes ${spec} from npm, and this test cannot tell what ${name} holds. Set ${name} to an exact version in the workflow, or add the step to CHOSEN_VERSIONS in scripts/workflow-steps.test.ts.`,
      ],
    ];
  });
};

const versionProblems = (
  file: string,
  source: string,
  listed = CHOSEN_VERSIONS
): string[] =>
  stepsOf(file, source).flatMap((step) =>
    readCommands(isString(step.fields.run) ? step.fields.run : "", step.env)
      .flatMap(looseSpecs)
      .filter(
        ([spec]) =>
          !listed.some(
            (entry) =>
              entry.file === file &&
              entry.step === step.name &&
              entry.spec === spec
          )
      )
      .map(([spec, problem]) => `${placeOf(step, spec)} ${problem}`)
  );

// A workflow with one job of these lines, as a pull request could add it.
const jobWith = (...steps: string[]): string =>
  [
    "on: pull_request",
    "jobs:",
    "  build:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    ...steps.map((line) => `      ${line}`),
  ].join("\n");

const runs = (command: string): string =>
  jobWith(
    "- name: Tool",
    "  run: |",
    ...command.split("\n").map((line) => `    ${line}`)
  );

const indented = (text: string, by: number): string =>
  text.replaceAll(/^(?=.)/gmu, " ".repeat(by));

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

  test.each(files)("%s never gives a fork our token", (file, lines) => {
    expect(forkTriggerProblems(file, lines.join("\n"))).toEqual([]);
  });

  test.each([
    ["on: pull_request_target", 1],
    ["on: [push, pull_request_target]", 1],
    ["on:\n  - push\n  - workflow_run", 3],
    ["on:\n  pull_request_target:\n    branches: [main]", 2],
    ['on: { "workflow_run": { workflows: [CI] } }', 1],
  ])("a fork trigger is found in %j", (source, line) => {
    const problems = forkTriggerProblems("a.yml", source);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith(`a.yml:${line} runs on `);
  });

  test.each(files)("%s checks out without keeping the token", (file, lines) => {
    expect(tokenProblems(file, lines.join("\n"))).toEqual([]);
  });

  test("a checkout that keeps the token is reported with its place", () => {
    const source = jobWith(
      "- run: echo a",
      "- name: Get the code",
      "  uses: actions/checkout@v7",
      "  with:",
      "    persist-credentials: true"
    );

    const problems = tokenProblems("a.yml", source);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith(
      'a.yml:8, job "build", step "Get the code" keeps the job token'
    );
    expect(problems[0]).toContain("TOKEN_CHECKOUTS");
  });

  test("a listed checkout stands for one step of one job", () => {
    const checkout = "- uses: actions/checkout@v7";
    const safe = [checkout, "  with:", "    persist-credentials: false"];

    const listed = [{ file: "a.yml", job: "build", step: "actions/checkout" }];

    const problems = (...steps: string[]): string[] =>
      tokenProblems("a.yml", jobWith(...steps), listed);

    expect(problems(checkout)).toEqual([]);
    expect(problems(checkout, checkout)).toHaveLength(1);
    expect(problems(...safe)).toHaveLength(1);
    expect(tokenProblems("b.yml", jobWith(checkout), listed)).toHaveLength(1);
  });

  test.each(files)(
    "%s takes npm packages at an exact version",
    (file, lines) => {
      expect(versionProblems(file, lines.join("\n"))).toEqual([]);
    }
  );

  test.each([
    "npx foo@1.2.3",
    "bunx @a/b@1.2.3 run",
    "bun x foo@1.2.3-beta.1",
    "npx foo@1.2.3+build.5",
    'npx "foo@1.2.3"',
    'v="$(npx foo@1.2.3)"',
    "npx foo@1.2.3|cat",
    "npx foo@1.2.3&&true",
    "npx foo@1.2.3 \\\n  --latest",
    "npx --yes --registry https://registry.npmjs.org/ foo@1.2.3",
    "npx --package foo@1.2.3 foo",
    "npm exec --package=foo@1.2.3 -- foo --all",
    "# npx foo@latest was here before\nnpx foo@1.2.3",
    "npx foo@1.2.3 # was: npx foo@latest",
    "bunx oxlint",
    "bun x tsc --noEmit",
    'echo "Run npx foo to fix it"',
    "echo Run \\`bunx foo\\`",
    "cat <<'EOF'\nnpx foo\nEOF",
    "npm ci",
    "npm install ./foo.tgz",
    "npm install -g foo@1.2.3",
    "npm view foo version",
    "bun install --frozen-lockfile --filter @a/b",
    "npx --no-install foo",
    "npx --no foo",
    "npx foo@v1.2.3",
    "npx foo@=1.2.3",
    "timeout -k 5 60 npx foo@1.2.3",
    "corepack pnpm dlx foo@1.2.3",
    "corepack enable",
    "npm create foo@1.2.3 -- --template bar",
    "VERSION=1.2.3\nnpx foo@$VERSION",
    `export VERSION="1.2.3"\nnpx "foo@\${VERSION}"`,
    "declare VERSION=1.2.3\nnpx foo@$VERSION",
    'tool=foo@1.2.3\nnpx "$tool"',
    'VERSION=1.2.3\ntool="foo@$VERSION"\nnpx "$tool"',
    "for v in 1.2.3 2.0.0; do npx foo@$v; done",
    'tarball="$(npm pack | tail -n1)"\nnpm install -g "$tarball"',
    'tarball="$(npm pack)"\nnpm install -g "./$tarball"',
    'npm install -g "$(npm pack)"',
    'npm install -g "$(basename "$(npm pack)")"',
    "file=$(npm pack --pack-destination dist)\nnpm install $file",
    'npm install -g "$GITHUB_WORKSPACE/pkg"',
  ])("%j is an exact version", (command) => {
    expect(versionProblems("a.yml", runs(command))).toEqual([]);
  });

  test.each([
    ["npx foo", "foo"],
    ["npx foo@latest", "foo@latest"],
    ["bunx foo@^1.2.3", "foo@^1.2.3"],
    ["bun x @a/b@1.2", "@a/b@1.2"],
    ["npx github:a/b", "github:a/b"],
    ["bunx oxlint@latest", "oxlint@latest"],
    ["npm exec foo@latest", "foo@latest"],
    ["npm install -g foo", "foo"],
    ["npm i foo@latest && npx foo@1.0.0", "foo@latest"],
    ["pnpm dlx foo", "foo"],
    ["pnpm dlx oxlint", "oxlint"],
    ["bun add -g foo", "foo"],
    ["yarn global add foo", "foo"],
    ["npx --package=foo@latest foo@1.0.0", "foo@latest"],
    ["npx -p foo@1.0.0 -p bar foo", "bar"],
    ["sudo CI=1 npx foo", "foo"],
    ["timeout 60 npx foo", "foo"],
    ["bash -c 'npx foo'", "foo"],
    ['echo "$(npx foo)"', "foo"],
    ["true; npx foo", "foo"],
    ["if true; then npx foo; fi", "foo"],
    ["timeout -k 5 60 npx foo", "foo"],
    ["nohup npx foo", "foo"],
    ["timeout 60 nohup npx foo", "foo"],
    ["timeout 60 env A=1 npx foo", "foo"],
    ["env A=1 npx foo", "foo"],
    ["/usr/bin/npx foo", "foo"],
    ["corepack pnpm dlx foo", "foo"],
    ["corepack pnpm dlx oxlint", "oxlint"],
    ["npm create foo", "foo"],
    ["npm create oxlint", "oxlint"],
    ["npx foo --no-install", "foo"],
    ["npm install $(npm pack foo@latest)", "foo@latest"],
  ])("%j is no exact version", (command, spec) => {
    const [problem, ...others] = versionProblems(
      "a.yml",
      runs(`# ${spec}\n${command}`)
    );

    expect(problem).toStartWith(
      `a.yml:9, job "build", step "Tool" takes ${spec} from npm`
    );
    expect(others).toEqual([]);
  });

  test.each([
    ["env:\n  VERSION: 1.2.3", "", ""],
    ["", "env:\n  VERSION: 1.2.3", ""],
    ["", "", "env:\n  VERSION: 1.2.3"],
    ["env:\n  VERSION: latest", "", "env:\n  VERSION: 1.2.3"],
  ])("a version from env %j %j %j is exact", (workflow, job, step) => {
    const source = [
      "on: push",
      workflow,
      "jobs:",
      "  build:",
      indented(job, 4),
      "    steps:",
      "      - name: Tool",
      indented(step, 8),
      '        run: npx foo@"$VERSION"',
    ].join("\n");

    expect(versionProblems("a.yml", source)).toEqual([]);
  });

  test.each([
    ["npx foo@$VERSION", "foo@$VERSION"],
    ["npx foo@$VERSION\nVERSION=1.2.3", "foo@$VERSION"],
    ["VERSION=1.2.3 npx foo@$VERSION", "foo@$VERSION"],
    ["(VERSION=1.2.3)\nnpx foo@$VERSION", "foo@$VERSION"],
    ["VERSION=$(cat v)\nnpx foo@$VERSION", "foo@$VERSION"],
    ["(npm pack; VERSION=$(cat v); npx foo@$VERSION)", "foo@$VERSION"],
    ["VERSION=1.2.3\nread VERSION\nnpx foo@$VERSION", "foo@$VERSION"],
    ["VERSION=$VERSION\nnpx foo@$VERSION", "foo@$VERSION"],
    [`npx foo@\${VERSION:-latest}`, `foo@\${VERSION:-latest}`],
    ["tool=foo@$VERSION\nnpx $tool", "$tool"],
    ["tool=foo\nnpx $tool@$VERSION", "$tool@$VERSION"],
    ["npx $VERSION/foo@latest", "$VERSION/foo@latest"],
  ])("%j says how to fix the variable", (command, spec) => {
    const [problem, ...others] = versionProblems("a.yml", runs(command));

    expect(problem).toStartWith("a.yml:");
    expect(problem).toContain(`takes ${spec} from npm`);
    expect(problem).toEndWith(
      "cannot tell what VERSION holds. Set VERSION to an exact version in the workflow, or add the step to CHOSEN_VERSIONS in scripts/workflow-steps.test.ts."
    );
    expect(others).toEqual([]);

    const listed = [{ file: "a.yml", spec, step: "Tool" }];

    expect(versionProblems("a.yml", runs(command), listed)).toEqual([]);
    expect(versionProblems("b.yml", runs(command), listed)).toHaveLength(1);
  });

  test.each([
    ["VERSION=latest\nnpx foo@$VERSION", "foo@latest"],
    [
      "if a; then VERSION=latest; else VERSION=1.2.3; fi\nnpx foo@$VERSION",
      "foo@latest",
    ],
    ["VERSION=foo\nnpx $VERSION", "foo"],
    ["VERSION=@a\nnpx $VERSION/foo", "@a/foo"],
    ['VERSION="$(npm pack foo@latest)"\nnpm i $VERSION', "foo@latest"],
  ])("%j says what the variable can hold", (command, value) => {
    const [problem, ...others] = versionProblems("a.yml", runs(command));

    expect(problem).toContain(`, which can be ${value}, from npm`);
    expect(others).toEqual([]);
  });

  // With a reader that finds no commands, every workflow would pass.
  test("the commands of a long script are read", () => {
    const file = "preview-release.yml";
    const source = fs.readFileSync(path.join(WORKFLOWS, file), "utf-8");

    const packages = stepsOf(file, source).flatMap(({ fields }) =>
      commandsOf(isString(fields.run) ? fields.run : "").flatMap(packagesRunBy)
    );

    expect(packages).toEqual(["pkg-pr-new@0.0.96"]);
  });

  test.each(["for name in a b", "until false"])(
    "the command inside `%s` is read",
    (loop) => {
      const script = `set -e\n${loop}; do\n  npx foo\ndone\necho done`;

      expect(commandsOf(script)).toContainEqual(["npx", "foo"]);
    }
  );
});
