/** The numbers, tables, configs and sample outputs of the docs, against the code. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  allRules,
  calculateScore,
  isAnalyzableCompose,
  loadConfig,
  parseCompose,
  runComposeRules,
  toJsonReport,
} from "../packages/core/src/index";
import type { DiagnosticSeverity } from "../packages/core/src/index";
import { REPORT_SCHEMA_VERSION } from "../packages/core/src/report";
import { SCORE_BUCKETS } from "../packages/core/src/scoring";
import cliManifest from "../packages/docker-doctor/package.json" with { type: "json" };
import { scaffoldActionWorkflow } from "../packages/docker-doctor/src/workflow-scaffold";
import { CLI_COMMANDS, runCli } from "./check-docs";
import { parseNumberWord } from "./check-rule-count";
import {
  DOCS_DIR,
  GENERATED_RULES_DIR,
  readDocs,
  readRepoFile,
  ROOT,
  section,
  splitDoc,
  tableRows,
} from "./docs-text";

const README = readRepoFile("README.md");
const CLI_PAGE = readRepoFile(`${DOCS_DIR}/reference/cli.mdx`);
const CONFIG_PAGE = readRepoFile(`${DOCS_DIR}/reference/configuration.mdx`);
const SCORING_PAGE = readRepoFile(`${DOCS_DIR}/reference/scoring.mdx`);
const ACTION_PAGE = readRepoFile(`${DOCS_DIR}/guides/github-actions.mdx`);
const START_PAGE = readRepoFile(`${DOCS_DIR}/guides/getting-started.mdx`);
const INTRO_PAGE = readRepoFile(`${DOCS_DIR}/index.mdx`);

const docs = readDocs();
let folder = "";

const makeProject = (files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(folder, "project-"));

  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }

  return dir;
};

beforeAll(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "docker-doctor-docs-"));
  // A config imports the package, which a checkout has not built.
  const installed = path.join(folder, "node_modules/@docker-doctor/cli");
  fs.mkdirSync(installed, { recursive: true });
  fs.writeFileSync(
    path.join(installed, "index.ts"),
    `export * from ${JSON.stringify(path.join(ROOT, "packages/docker-doctor/src/index.ts"))};\n`
  );
});

afterAll(() => {
  fs.rmSync(folder, { force: true, recursive: true });
});

const fencesOf = (text: string, lang: string): string[] =>
  splitDoc(text)
    .fences.filter((fence) => fence.lang === lang)
    .map(({ code }) => code);

const firstFence = (text: string, lang: string): string =>
  fencesOf(text, lang)[0] ?? "";

const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

// The docs leave out the drawing beside the score and the links below it.
const expectShown = (sample: string, output: string): void => {
  const printed = linesOf(output);
  let next = 0;

  const missing = linesOf(sample).filter((line) => {
    const found = printed.findIndex(
      (candidate, index) => index >= next && candidate.includes(line)
    );

    next = found === -1 ? next : found + 1;

    return found === -1;
  });

  expect(sample).not.toBe("");
  expect(missing).toEqual([]);
};

// Each of these starts the CLI, up to four times, on a machine that may be busy.
const SCAN_TIMEOUT_MS = 30_000;

describe("sample outputs", () => {
  const [before = "", after = ""] = fencesOf(README, "dockerfile");

  test(
    "the README shows the finding and the two scores of its Dockerfiles",
    () => {
      const first = makeProject({ Dockerfile: before });

      const fixed = makeProject({
        ".dockerignore": "*.log",
        Dockerfile: after,
      });

      expectShown(
        firstFence(README, "text"),
        runCli([first, "--verbose"]).stdout
      );

      const stated = /from `(?<from>\d+)` to `(?<to>\d+)`/u.exec(
        README
      )?.groups;

      expect({
        from: runCli([first, "--score"]).stdout.trim(),
        to: runCli([fixed, "--score"]).stdout.trim(),
      }).toEqual({ from: stated?.from ?? "", to: stated?.to ?? "" });
      expect(runCli([fixed]).stdout).toContain("Performance › 0 issues");
    },
    SCAN_TIMEOUT_MS
  );

  test(
    "the introduction shows two scans of the README's Dockerfile",
    () => {
      const dir = makeProject({ Dockerfile: before });
      const [summary = "", verbose = ""] = fencesOf(INTRO_PAGE, "text");

      expectShown(summary, runCli([dir]).stdout);
      expectShown(verbose, runCli([dir, "--verbose"]).stdout);
    },
    SCAN_TIMEOUT_MS
  );

  test(
    "Getting Started shows the scan of the fixture it names",
    () => {
      const fixture = /`(?<dir>packages\/[\w/-]+)` fixture/u.exec(START_PAGE);

      expectShown(
        firstFence(START_PAGE, "text"),
        runCli([fixture?.groups?.dir ?? ""]).stdout
      );
    },
    SCAN_TIMEOUT_MS
  );

  test(
    "Configuration quotes the warnings about unknown keys",
    () => {
      const dir = makeProject({
        "docker-doctor.config.json": JSON.stringify({
          categories: { security: "off" },
          ignore: { file: [] },
          rule: {},
          rules: { "no-root-user": "off" },
        }),
      });

      const printed = runCli([dir]).stderr.replaceAll(dir, "/repo");
      const quoted = linesOf(fencesOf(CONFIG_PAGE, "text").at(-1) ?? "");

      expect(linesOf(printed).toSorted()).toEqual(quoted.toSorted());
    },
    SCAN_TIMEOUT_MS
  );
});

describe("the CLI reference", () => {
  const SHOWN_BY_COMMANDER = new Set(["--help"]);

  test.each([
    ["## Default scan command", ""],
    ["## Install for agents", "install"],
  ])("lists every flag under %s", (heading, command) => {
    const listed = tableRows(section(CLI_PAGE, heading))
      .filter(([flag]) => flag?.startsWith("--"))
      .map(([flag, alias]) => `${flag?.split(" ")[0]} ${alias}`.trim())
      .filter((flag) => !SHOWN_BY_COMMANDER.has(flag.split(" ")[0] ?? ""));

    const options = CLI_COMMANDS.get(command)?.options ?? [];

    expect(listed.toSorted()).toEqual(
      options
        .filter(({ long }) => !SHOWN_BY_COMMANDER.has(long))
        .map(({ long, short }) => `${long} ${short ?? ""}`.trim())
        .toSorted()
    );
  });

  test("lists every field of the JSON report", () => {
    const report = toJsonReport({
      analyzedFiles: 0,
      baseline: null,
      diagnostics: [],
      failures: [],
      label: null,
      project: { composeFiles: [], dockerfiles: [] },
      score: null,
      suppressed: [],
    });

    const [fields = ""] = section(CLI_PAGE, "## JSON report").split(
      "| Version |"
    );

    const listed = tableRows(fields).flatMap(([names]) =>
      (names ?? "").split(", ")
    );

    expect(listed.toSorted()).toEqual(Object.keys(report).toSorted());
  });

  test("ends its version table at the current schema", () => {
    const [, versions = ""] = section(CLI_PAGE, "## JSON report").split(
      "| Version |"
    );

    const rows = tableRows(`| Version |${versions}`);
    const changelog = readRepoFile("packages/docker-doctor/CHANGELOG.md");

    expect(Number(rows.at(-1)?.[0])).toBe(REPORT_SCHEMA_VERSION);
    expect(
      rows
        .map(([, release]) => release)
        .filter((release) => !changelog.includes(`\n## ${release}\n`))
    ).toEqual([]);
  });
});

const scoreOf = (severity: DiagnosticSeverity) =>
  calculateScore(
    [{ file: "Dockerfile", help: "", message: "", rule: "", severity }],
    1
  ).score;

describe("scoring", () => {
  test.each([
    ["README.md", section(README, "## How the score works")],
    ["scoring.mdx", section(SCORING_PAGE, "## Penalty per diagnostic")],
  ])("%s gives the penalty of each severity", (_file, text) => {
    const penalties = new Map(
      tableRows(text).map(([severity, penalty]) => [severity, Number(penalty)])
    );

    for (const severity of ["error", "warning", "info"] as const) {
      expect(scoreOf(severity)).toBe(
        Math.round(100 * Math.exp(-(penalties.get(severity) ?? 0) / 70))
      );
    }
  });

  test("the labels and thresholds are the ones of the code", () => {
    const [labels = ""] = SCORING_PAGE.split("## Penalty per diagnostic");

    const thresholds = SCORE_BUCKETS.map(({ emoji, label, min }, index) => [
      `${label} ${emoji}`,
      min === 0
        ? `score < ${SCORE_BUCKETS[index - 1]?.min}`
        : `score >= ${min}`,
    ]);

    expect(tableRows(labels)).toEqual(thresholds);

    for (const { emoji, label, min } of SCORE_BUCKETS) {
      expect(README).toContain(`${label} ${emoji}`);
      expect(README).toContain(
        min === 0 ? `otherwise ${label}` : `\`>= ${min}\` ${label}`
      );
    }
  });

  test("Scoring lists what makes a Compose file count", () => {
    const page = section(SCORING_PAGE, "## Averaged per file");

    const counted = {
      configs: "{ app: { file: ./app.conf } }",
      jobs: "{ migrate: { image: app } }",
      models: "{ llm: { model: ai/smollm2 } }",
      secrets: "{ token: { file: ./token } }",
      services: "{ app: { image: app } }",
      version: '"3"',
      volumes: "{ data: { driver_opts: { type: none } } }",
    };

    for (const [key, value] of Object.entries(counted)) {
      const compose = parseCompose(`${key}: ${value}`, "compose.yaml");

      expect(isAnalyzableCompose(compose)).toBe(true);
      expect(page).toContain(`\`${key}\``);
    }

    expect(
      isAnalyzableCompose(parseCompose("networks: { app: {} }", "compose.yaml"))
    ).toBe(false);
  });

  test("the FAQ counts the rules with error severity", () => {
    const faq = readRepoFile(`${DOCS_DIR}/guides/faq.mdx`);
    const count = /\b(?<word>\w+) rules have `error` severity/u.exec(faq);

    expect(parseNumberWord(count?.groups?.word ?? "")).toBe(
      allRules.filter(({ defaultSeverity }) => defaultSeverity === "error")
        .length
    );
  });
});

// Loads the config, removes the file it came from, and goes on with the rest.
const pickInOrder = async (
  dir: string,
  names: readonly string[]
): Promise<string[]> => {
  const [next, ...rest] = names;

  if (next === undefined) {
    return [];
  }

  let message = "";

  try {
    await loadConfig(dir);
  } catch (error: unknown) {
    message = String(error);
  }

  const picked = names.find((name) => message.includes(`/${name}`));
  fs.rmSync(path.join(dir, next));

  return [picked ?? message, ...(await pickInOrder(dir, rest))];
};

describe("configs", () => {
  const CONFIG_NAME_RE = /^\/\/ (?<name>docker-doctor\.config\.\w+)\n/u;

  const configName = (lang: string, code: string): string | undefined => {
    if (lang === "ts") {
      return CONFIG_NAME_RE.exec(code)?.groups?.name;
    }

    const isConfig =
      (lang === "json" || lang === "yaml") &&
      /docker-doctor\.config|docker-doctor\.vercel\.app\/schema\.json/u.test(
        code
      );

    return isConfig ? `docker-doctor.config.${lang}` : undefined;
  };

  const configs = docs.flatMap(({ file, text }) =>
    splitDoc(text).fences.flatMap(({ code, lang, line }) => {
      const name = configName(lang, code);

      return name === undefined
        ? []
        : [[`${file}:${line}`, { code, name }] as const];
    })
  );

  test("the docs show a config of each format", () => {
    expect(new Set(configs.map(([, { name }]) => path.extname(name)))).toEqual(
      new Set([".json", ".ts", ".yaml"])
    );
  });

  test.each(configs)("%s loads without a warning", async (_place, config) => {
    const warnings: string[] = [];

    const loaded = await loadConfig(
      makeProject({ [config.name]: config.code }),
      undefined,
      (message) => {
        warnings.push(message);
      }
    );

    expect(Object.keys(loaded)).not.toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("the files are looked for in the order the page gives", async () => {
    const listed = [
      ...section(CONFIG_PAGE, "## File resolution").matchAll(
        /^\d+\. .*?`(?<name>[^`]+)`/gmu
      ),
    ].map(({ groups }) =>
      groups?.name === '"dockerDoctor"' ? "package.json" : (groups?.name ?? "")
    );

    // Every file is broken, so the error names the one that was picked.
    const dir = makeProject(
      Object.fromEntries(
        listed.map((name) => [
          name,
          name === "package.json" ? '{ "dockerDoctor": [] }' : "{ broken",
        ])
      )
    );

    expect(listed).toHaveLength(10);
    expect(await pickInOrder(dir, listed)).toEqual(listed);
  });
});

describe("the GitHub Action guide", () => {
  const action = readRepoFile("action.yml");

  const entriesUnder = (key: string) => {
    const [, body = ""] = action.split(`\n${key}:\n`);
    const [block = ""] = body.split(/\n(?=\S)/u);

    return block.split(/\n(?= {2}\w)/u).map((entry) => ({
      name: entry.trim().split(":", 1)[0],
      value: /default: "(?<value>[^"]*)"/u.exec(entry)?.groups?.value ?? "",
    }));
  };

  test("lists every input with its default", () => {
    const inputs = entriesUnder("inputs").map(({ name, value }) => [
      name,
      value === "" ? "—" : value,
    ]);

    const listed = tableRows(section(ACTION_PAGE, "## Inputs"));

    expect(listed.map(([name, value]) => [name, value])).toEqual(inputs);
  });

  test("names every output", () => {
    const [sentence = ""] = section(ACTION_PAGE, "## Outputs")
      .trim()
      .split(". ");

    expect(
      [...sentence.matchAll(/`(?<name>[^`]+)`/gu)].map(
        ({ groups }) => groups?.name
      )
    ).toEqual(entriesUnder("outputs").map(({ name }) => name));
  });

  test("starts with the workflow the CLI writes", async () => {
    const rootDir = makeProject({});
    fs.mkdirSync(path.join(rootDir, ".git"));

    await scaffoldActionWorkflow({
      actionRef: "PunGrumpy/docker-doctor@v1",
      confirmOverwrite: async () => await Promise.resolve(false),
      rootDir,
    });

    const written = fs.readFileSync(
      path.join(rootDir, ".github/workflows/docker-doctor.yml"),
      "utf-8"
    );

    expect(firstFence(ACTION_PAGE, "yaml")).toBe(
      `# .github/workflows/docker-doctor.yml\n${written.trimEnd()}`
    );
  });
});

test("every page asks for the Node.js version the CLI needs", () => {
  const needed = cliManifest.engines.node
    .slice(">=".length)
    .split(".")
    .slice(0, 2)
    .join(".");

  const stated = docs.flatMap(({ file, text }) =>
    [...text.matchAll(/Node\.js (?<version>\d\d\.\d\d?)/gu)].map(
      ({ groups }) => `${file}: ${groups?.version}`
    )
  );

  expect(stated).not.toEqual([]);
  expect(stated.filter((line) => !line.endsWith(` ${needed}`))).toEqual([]);
});

test("a rule that reports on a Compose file says so on its page", () => {
  const compose = [
    "services:",
    "  app:",
    "    build:",
    "      context: .",
    "      network: host",
    "    user: root",
  ].join("\n");

  const reported = new Set(
    runComposeRules(parseCompose(compose, "compose.yaml"), "compose.yaml").map(
      ({ rule }) => rule.slice("docker-doctor/".length)
    )
  );

  expect(reported).toContain("no-root-user");
  expect(reported).toContain("no-unsafe-build-features");

  for (const name of reported) {
    expect(readRepoFile(`${GENERATED_RULES_DIR}/${name}.mdx`)).toMatch(
      /^- \*\*Applies to\*\* — .*Docker Compose files$/mu
    );
  }
});

test("the README on npm is the README of the repository", () => {
  expect(readRepoFile("packages/docker-doctor/README.md")).toBe(README);
});

test("CONTRIBUTING names every command the pre-commit hook runs", () => {
  const hook = readRepoFile(".husky/pre-commit");

  const text = section(
    readRepoFile(".github/CONTRIBUTING.md"),
    "### The Pre-commit Hook"
  );

  const commands = [
    ...hook.matchAll(/^(?: {2})?(?<command>bun run [\w:-]+)$/gmu),
  ].map(({ groups }) => groups?.command ?? "");

  expect(commands).not.toEqual([]);
  expect(commands.filter((name) => !text.includes(`\`${name}\``))).toEqual([]);
});
