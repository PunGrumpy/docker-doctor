/** Edits of a small docs tree that `check-docs.test.ts` tries, one at a time. */
import type { Doc } from "./docs-text";

export interface PageEdit {
  readonly file: string;
  /** Whether the edit is a page of its own, new or in place of the old one. */
  readonly isWholePage?: boolean;
  /** What the edit writes. */
  readonly now: string;
  /** What it replaces. Without it, `now` is new text at the end of the page. */
  readonly was?: string;
}

export interface DocsEdit extends PageEdit {
  readonly name: string;
  /** What the same edit changes on other pages. */
  readonly others?: readonly PageEdit[];
}

export interface WrongEdit extends DocsEdit {
  /** A part of the problem that the check has to report. */
  readonly problem: string;
}

const README = "README.md";
const CONTRIBUTING = ".github/CONTRIBUTING.md";
const EXAMPLE = ".github/EXAMPLE.md";
const SECURITY = "SECURITY_MODEL.md";
const VIDEOS = "packages/videos/README.md";
const DOCS = "apps/web/content/docs";
const ACTIONS = `${DOCS}/guides/github-actions.mdx`;
const CI = `${DOCS}/guides/ci-and-git-hooks.mdx`;
const CLI = `${DOCS}/reference/cli.mdx`;
const COMPARISON = `${DOCS}/guides/comparison.mdx`;
const CONFIGURATION = `${DOCS}/reference/configuration.mdx`;
const FAQ = `${DOCS}/guides/faq.mdx`;
const SANDBOXES = `${DOCS}/guides/docker-sandboxes.mdx`;
const SCORING = `${DOCS}/reference/scoring.mdx`;
const START = `${DOCS}/guides/getting-started.mdx`;
const JENKINS = `${DOCS}/guides/jenkins.mdx`;
const ROOT_USER = `${DOCS}/reference/rules/no-root-user.mdx`;

const fence = (lang: string, ...lines: readonly string[]): string =>
  ["```".concat(lang), ...lines, "```"].join("\n");

const table = (...rows: readonly string[]): string => {
  const [header = "", ...body] = rows;

  return [header, header.replaceAll(/[^|]+/gu, " --- "), ...body].join("\n");
};

/** An expression of GitHub Actions. */
const expression = (text: string): string => `\${{ ${text} }}`;

const NPX = "npx @docker-doctor/cli@latest";
const SCHEMA = "https://docker-doctor.vercel.app/schema.json";
const FLAG_HEADER = "| Flag | Alias | Description |";
const CODE_HEADER = "| Code | Meaning |";
const INPUT_HEADER = "| Input | Default |";
const VERSION_ROW = "| `version` | `latest` |";
const CONFIG_ROW = "| `config` | — |";
const NOTHING_ROW = "| `0` | Nothing found. |";
const VERIFY = "## Verify it";
const TS_CONFIG_COMMENT = "// docker-doctor.config.ts";

const SIGNALS_ROW = "| `129` / `130` / `131` / `143` | Ended by a signal. |";

const NODE_IMAGE = "FROM node:22-slim";

const jsonConfig = (...lines: readonly string[]): string =>
  fence("json", "{", `  "$schema": "${SCHEMA}",`, ...lines, "}");

const yamlConfig = (...lines: readonly string[]): string =>
  fence("yaml", `# yaml-language-server: $schema=${SCHEMA}`, ...lines);

const page = (file: string, ...blocks: readonly string[]): Doc => ({
  file,
  text: `${["# A page", ...blocks].join("\n\n")}\n`,
});

/**
 * The pages that the edits change. They are not the real ones, because an
 * honest edit of a real page must not break a test of the check.
 */
export const SMALL_DOCS: readonly Doc[] = [
  page(README, "See [the scope](SECURITY_MODEL.md#out-of-scope)."),
  page(SECURITY, "## Out of scope", "The daemon."),
  page(CONTRIBUTING, "See [the scope](../SECURITY_MODEL.md#out-of-scope)."),
  page(EXAMPLE),
  page(VIDEOS),
  page(
    ACTIONS,
    "## Inputs",
    table(
      INPUT_HEADER,
      "| `directory` | `.` |",
      VERSION_ROW,
      "| `blocking` | `none` |",
      "| `comment` | `true` |",
      "| `commit-status` | `true` |",
      CONFIG_ROW
    )
  ),
  page(CI),
  page(
    CLI,
    "## Exit codes",
    table(
      CODE_HEADER,
      NOTHING_ROW,
      "| `1` | A finding. |",
      "| `2` | Scan incomplete. |",
      SIGNALS_ROW
    ),
    "## Baseline",
    "## Install",
    table(
      FLAG_HEADER,
      "| `--agent <agents...>` | `-a` | For these agents. |",
      "| `--global` | `-g` | For the whole machine. |"
    )
  ),
  page(COMPARISON),
  page(CONFIGURATION),
  page(FAQ),
  page(SANDBOXES, VERIFY),
  page(SCORING),
  page(START),
  page(ROOT_USER, "- **Applies to** — Dockerfiles and Docker Compose files"),
];

type NamedText = readonly [name: string, now: string];

const editsOf = (file: string, texts: readonly NamedText[]): DocsEdit[] =>
  texts.map(([name, now]) => ({ file, name, now }));

const commandsOf = (
  file: string,
  commands: readonly string[],
  lang = "bash"
): DocsEdit[] =>
  commands.map((command) => ({
    file,
    name: `the command ${JSON.stringify(command)}`,
    now: fence(lang, command),
  }));

const HONEST_COMMANDS = [
  `${NPX} . 2>/dev/null`,
  `${NPX} . --json 2>&1 | tee scan.log`,
  `${NPX} . --json >report.json`,
  `${NPX} .; echo $?`,
  `${NPX} . \\\n  --json \\\n  --fail-on warning`,
  `${NPX} "$PWD"`,
  `${NPX} $GITHUB_WORKSPACE --score`,
  `${NPX} "./my project" --verbose`,
  `${NPX} -vs .`,
  `${NPX} -cconfig.json . --fail-on="$LEVEL" "$@"`,
  `${NPX} install -g -a claude-code codex\n${NPX} rules help`,
  "docker-doctor [dir] [--verbose]\ndocker-doctor <path to scan> --config <file>",
  "docker-doctor --verbose -- --odd-name",
  "NO_COLOR=1 docker-doctor . --baseline=base.json &> out.log &",
  "# docker-doctor reads the config first",
  `${NPX} . --verbose # docker-doctor --colors is not a flag`,
  `if ! ${NPX} . --score; then echo "docker-doctor --failed"; fi`,
  `docker run --rm --platform linux/amd64 -v "$PWD:/work" node:22 npx --yes @docker-doctor/cli@latest /work`,
  "docker build --no-cache --build-arg A=1 --target build -t docker-doctor .\ndocker run docker-doctor --verbos",
  "docker compose --profile lint run linter docker-doctor /src --score",
  `for dir in services/*; do ${NPX} "$dir"; done`,
  "npx --package @docker-doctor/cli docker-doctor services",
  "npx --yes --registry https://registry.npmjs.org @docker-doctor/cli@^0.13 . --json",
  "npm install --save-dev @docker-doctor/cli\nhadolint --failure-threshold warning Dockerfile",
  `cat > notes.txt <<'EOF'\ndocker-doctor --later is only text here\nEOF`,
  `cat <<EOF>notes.txt\ndocker-doctor --later is only text here\nEOF`,
  "bun run bundle",
];

const HONEST_MAINTAINER_COMMANDS = [
  "bun run --filter @docker-doctor/cli build\nbun run -F @docker-doctor/cli build",
  "bun run scripts/check-rule-count.ts\nbun run turbo --version",
  "bun run --cwd packages/core typecheck\ncd packages/videos && bun run upgrade",
  "(cd packages/videos && bun run upgrade)\nbun run docs:rules",
  "cd ../my-app && bun run bundle",
];

/** Flags of Docker and Compose, which are not flags of docker-doctor. */
const HONEST_FLAGS = [
  "--no-cache",
  "--build-arg",
  "--target",
  "--platform",
  "--chown",
  "--profile",
  "--scope",
];

/** Ways to write the name of the input `config`. */
const HONEST_INPUT_NAMES = [
  "[`config`](/docs/reference/configuration)",
  "[config](/docs/reference/configuration)",
  "`config` (optional)",
  "**`config`**, a path",
  "config",
];

const HONEST_DEFAULTS: readonly (readonly [
  name: string,
  was: string,
  cells: readonly string[],
])[] = [
  [
    "config",
    "—",
    ["(none)", "*none*", "`none`", '`""`', "''", "(empty)", "Not set.", ""],
  ],
  [
    "comment",
    "`true`",
    ['"true"', '`"true"`', "**`true`**", "true", "`true` (a string)"],
  ],
  ["blocking", "`none`", ["none"]],
  ["version", "`latest`", ["[`latest`](https://docs.npmjs.com)"]],
];

const HONEST_INPUT_ROWS: readonly DocsEdit[] = [
  ...HONEST_INPUT_NAMES.map((name) => ({
    file: ACTIONS,
    name: `the input ${name}`,
    now: `| ${name} | — |`,
    was: CONFIG_ROW,
  })),
  ...HONEST_DEFAULTS.flatMap(([name, was, cells]) =>
    cells.map((cell) => ({
      file: ACTIONS,
      name: `the default ${cell} of ${name}`,
      now: `| \`${name}\` | ${cell} |`,
      was: `| \`${name}\` | ${was} |`,
    }))
  ),
  {
    file: ACTIONS,
    name: "two inputs in one row",
    now: "| `comment`, `commit-status` | `true` |",
    was: "| `comment` | `true` |\n| `commit-status` | `true` |",
  },
];

const HONEST_TEXTS: readonly DocsEdit[] = [
  ...editsOf(CLI, [
    [
      "a wrong flag in a sentence",
      "`docker-doctor --verbos` prints an error and exits `1`.",
    ],
    ["a wrong command in a sentence", "`docker-doctor scan` is not a command."],
    [
      "a baseline that could not be read",
      "The scan exits `1` when a baseline file could not be read.",
    ],
    [
      "an exit code that a scan does not have",
      "An incomplete scan never exits `1`, whatever `--fail-on` says.",
    ],
    [
      "an exit code of an earlier release",
      "Up to 0.5.2, docker-doctor exits `1` when a file could not be parsed.",
    ],
    [
      "an incomplete scan in other words",
      "A scan that skipped a file it could not parse ends with `2`.",
    ],
    [
      "the default in other words",
      "`--fail-on` takes a severity and defaults to `error`.",
    ],
    [
      "the defaults of rules next to a flag",
      "With `--fail-on error`, rules that default to `warning` do not fail the scan.",
    ],
    [
      "two tables for the flags of one command",
      `${table(FLAG_HEADER, "| `--global` | `-g` | For the whole machine. |")}\n\n${table(FLAG_HEADER, "| `--agent <agents...>` | `-a` | For these agents. |")}`,
    ],
    [
      "a table of the flags of another tool",
      table(
        FLAG_HEADER,
        "| `--config` | `-c` | The config of hadolint. |",
        "| `--no-fail` |  | Never fails. |",
        "| `--ignore` |  | Leaves a rule out. |"
      ),
    ],
    [
      "a table that compares flags",
      table(
        "| Flag | In Trivy |",
        "| `--fail-on` | `--severity` |",
        "| `--exit-code` | The same. |"
      ),
    ],
    [
      "a table of the exit codes of a container",
      table(
        CODE_HEADER,
        "| `125` | The daemon could not start the container. |",
        "| `64` | The program was used in a wrong way. |"
      ),
    ],
    [
      "an exit code that a shell reports",
      table(
        CODE_HEADER,
        NOTHING_ROW,
        "| `137` | The container ran out of memory. |",
        "| `1` / `2` | See above. |"
      ),
    ],
    [
      "a table of the fields of one finding",
      table(
        "| Field | Meaning |",
        "| `rule` | The key of the rule. |",
        "| `line` | The line, when it is known. |"
      ),
    ],
  ]),
  ...editsOf(CI, [
    [
      "a table of the exit codes of a container on another page",
      table(CODE_HEADER, "| `1` | An error. |", "| `64` | A wrong flag. |"),
    ],
    [
      "a scan that the runner kills",
      "When the runner runs out of memory, the scan exits `137`.",
    ],
    [
      "the exit code of a wrapper",
      "After an incomplete scan, the wrapper script exits with `3`.",
    ],
    [
      "a hook whose name mentions docker-doctor",
      fence(
        "yaml",
        "- name: docker-doctor --all of it",
        "  run: npx --yes @docker-doctor/cli@latest ."
      ),
    ],
    [
      "a fence in a list",
      `1. Run it:\n\n   \`\`\`console\n   $ ${NPX} . --score\n   docker-doctor --84\n   \`\`\``,
    ],
  ]),
  ...editsOf(ACTIONS, [
    [
      "a step whose name is a sentence about docker-doctor",
      fence(
        "yaml",
        "- name: Run docker-doctor on every pull request",
        "  uses: PunGrumpy/docker-doctor@v1",
        "  with:",
        "    config: .github/docker-doctor.config.json"
      ),
    ],
    [
      "outputs of another step",
      fence("yaml", `- run: echo ${expression("steps.build.outputs.digest")}`),
    ],
    [
      "a sentence about the outputs",
      "Later steps can read what the scan found.",
    ],
    [
      "a table of the outputs",
      table(
        "| Output | Meaning |",
        "| `score`, `label` | Empty without a score. |",
        "| `error-count` | Errors. |",
        "| `warning-count` | Warnings. |",
        "| `info-count` | Notes. |",
        "| `total-issues` | All of them. |"
      ),
    ],
    [
      "a table that shows one output",
      table("| Output | Example |", "| `score` | `87` |"),
    ],
    [
      "a table of the inputs of another action",
      table(INPUT_HEADER, "| `persist-credentials` | `true` |"),
    ],
    [
      "defaults in other words",
      table(
        INPUT_HEADER,
        "| `directory` | The repository root (`.`) |",
        "| `config` | Looks for `docker-doctor.config.*` |"
      ),
    ],
  ]),
  ...editsOf(CONTRIBUTING, [
    [
      "a script of one workspace package",
      "Build the CLI with `bun run --filter @docker-doctor/cli build`.",
    ],
    [
      "a file that only a build writes",
      "The build writes `packages/docker-doctor/dist/cli.mjs`.",
    ],
    [
      "a file that the reader is about to write",
      "Name the file `packages/core/src/rules/my-rule.ts`, or after its category.",
    ],
    [
      "a folder that is an example",
      "Add a fixture, for example `packages/core/test/fixtures/my-rule/Dockerfile`.",
    ],
    [
      "a file that is gone",
      "The old `scripts/sync-rules.ts` is gone. `bun run sync:rules` went with it.",
    ],
    [
      "links that GitHub serves",
      "See [the scope](../SECURITY_MODEL.md#out-of-scope), [the issues](../../issues) and [a line](../README.md?plain=1#L10).",
    ],
  ]),
  ...editsOf(COMPARISON, [
    [
      "a script of the reader's own project",
      "Run `bun run bundle` in a builder stage, and copy `packages/api/dist`.",
    ],
    [
      "names that look like rules",
      "Set `no-new-privileges` and `read-only`, and keep `no-log-init`.",
    ],
    [
      "a rule of another linter",
      "DCLint's `no-version-field` does the same as our `no-version-key`.",
    ],
    [
      "a flag of another tool with the name of one of ours",
      "The scanner grype has a `--fail-on high` flag of its own.",
    ],
    [
      "the exit code of a linter",
      "hadolint exits `1` when a file could not be parsed.",
    ],
    ["the exit code of a scanner", "Trivy exits `1` on an incomplete scan."],
  ]),
  ...editsOf(README, [
    [
      "other words around the two scores",
      "This takes that Dockerfile's score from `77` up to `87`.",
    ],
    ["no scores at all", "This takes that Dockerfile up a notch."],
  ]),
  ...editsOf(CONFIGURATION, [
    [
      "a text fence at the end",
      fence("text", "services/", "  api/Dockerfile", "  web/Dockerfile"),
    ],
    [
      "a list of three example configs",
      "1. `docker-doctor.config.yaml` for a small project\n2. `docker-doctor.config.json` for an editor\n3. `docker-doctor.config.ts` for a computed config",
    ],
    [
      "steps that name one config file each",
      "1. Delete `docker-doctor.config.js`.\n2. Create `docker-doctor.config.ts`.\n3. Run the scan again.",
    ],
    [
      "a snippet that only shows a type",
      fence(
        "ts",
        'import type { DockerDoctorConfig } from "@docker-doctor/cli";',
        "",
        "const base: DockerDoctorConfig = { rules: {} };"
      ),
    ],
    [
      "a config that imports a shared file and a package",
      fence(
        "ts",
        TS_CONFIG_COMMENT,
        'import base from "../docker-doctor.base.ts";',
        'import shared from "@acme/docker-doctor-config";',
        "",
        "export default { ...base, ...shared };"
      ),
    ],
    [
      "a config that must never run",
      `${fence("ts", TS_CONFIG_COMMENT, "process.exit(0);")}\n\n${fence("ts", TS_CONFIG_COMMENT, "while (true) {}")}`,
    ],
    [
      "a config that is commented out",
      yamlConfig("# rules:", '#   "docker-doctor/no-root-user": off'),
    ],
    [
      "a config that is shown as invalid",
      `docker-doctor refuses this config, because \`fatal\` is no severity:\n\n${fence("yaml", "# docker-doctor.config.yaml", "rules:", '  "docker-doctor/no-root-user": fatal')}`,
    ],
    [
      "a config with a part left out",
      jsonConfig('  "rules": {', "    ...", "  }"),
    ],
    [
      "a config with every key",
      jsonConfig(
        '  "categories": { "Image Size": "off" },',
        '  "ignore": { "files": ["examples/**"] },',
        '  "rules": { "docker-doctor/no-root-user": "error" }'
      ),
    ],
    [
      "a warning about a typo in a rule",
      fence(
        "text",
        'Warning: Unknown rule "docker-doctor/no-root-usr" in docker-doctor.config.json.'
      ),
    ],
    [
      "how deep another parser goes",
      "The parser that Compose uses stops at 10,000 levels.",
    ],
  ]),
  ...editsOf(START, [
    [
      "a text fence before a heading",
      `${fence("text", "$ ls", "Dockerfile")}\n\n## Read more`,
    ],
    [
      "a sample with a part left out",
      `A scan of \`packages/docker-doctor/test/fixtures/with-error\` prints:\n\n${fence("text", "All 3 issues", "...", "84 / 100 Good ✅")}`,
    ],
    [
      "a sample of a project that the page does not show",
      `## Another project\n\n${fence("text", "All 12 issues", "", "Security › 4 issues")}`,
    ],
    [
      "the output of a Dockerfile and a Compose file",
      `### Two files\n\n${fence("dockerfile", NODE_IMAGE, 'CMD ["node", "a.js"]')}\n\n${fence("yaml", "services:", "  app:", "    build: .", "    privileged: true")}\n\n${fence("text", "All 6 issues", "", "Compose › 3 issues")}`,
    ],
  ]),
  ...editsOf(FAQ, [
    ...HONEST_FLAGS.map((flag): NamedText => [
      `the flag ${flag}`,
      `Pass \`${flag}\` when you need it.`,
    ]),
    [
      "the exit code of a container",
      "The container exits with code `137` when it runs out of memory.",
    ],
    [
      "the severity counts in other words",
      "Out of the box four rules default to `error` severity.",
    ],
    [
      "the severities of one sample",
      "In this file two rules have `error` severity.",
    ],
    ["another version of Node.js that works", "Node.js 24.11 also works."],
    [
      "brackets that are no link",
      "Arrays such as `a[0](b)`, and text like [optional](see below).",
    ],
    ["what another tool needs", "Vite needs Node.js 20.19 or later."],
    [
      "links in a comment and in code",
      '{/*\n[an old page](/docs/gone)\n\n```bash\ndocker-doctor --old\n```\n*/}\n\nWrite `[a link](/docs/gone)` like this, or `"docker-doctor/<rule>"`.',
    ],
    [
      "links that are no page of this site",
      "[mail](mailto:a@example.com), [other](//example.com/x), [top](#top), [docs](https://docs.docker.com/gone).",
    ],
  ]),
  ...editsOf(SCORING, [
    ["a K that an earlier release had", "The previous `K = 40` was too harsh."],
    [
      "the average score of a monorepo",
      `### Example\n\n${fence("dockerfile", NODE_IMAGE, "COPY . .", "RUN npm ci")}\n\n${fence("dockerfile", NODE_IMAGE, "RUN npm ci")}\n\nOver 20 services, this took the average score from \`81\` to \`84\`.`,
    ],
  ]),
  ...editsOf(SANDBOXES, [
    [
      "links to files that the site serves",
      "See [the index](/llms.txt), [this page](/docs/guides/faq.md) and [the map](/sitemap.xml).",
    ],
    [
      "a network that is named like a rule",
      "Call the network `no-root-net` and the image `docker-doctor/my-app:2`.",
    ],
    [
      "a heading and links to it",
      "## 🏆 `--fail-on` & _more_\n\nSee [more](#---fail-on--more) and [again](/docs/guides/docker-sandboxes#---fail-on--more).",
    ],
  ]),
  {
    file: SANDBOXES,
    name: "a renamed heading that no page links to",
    now: "## Check that it works",
    was: VERIFY,
  },
  {
    file: FAQ,
    name: "a link to a heading of another page",
    now: "[Verify it](/docs/guides/docker-sandboxes#verify-it).",
  },
  {
    file: JENKINS,
    isWholePage: true,
    name: "a new page that links to itself, and a link to its heading",
    now: "---\ntitle: Jenkins\n---\n\n## Pipeline\n\nSee [the pipeline](/docs/guides/jenkins#pipeline) and [scoring](../reference/scoring.mdx).",
    others: [{ file: CI, now: "[Jenkins](/docs/guides/jenkins#pipeline)" }],
  },
  {
    file: SECURITY,
    name: "a renamed heading and the links to it",
    now: "## Not covered",
    others: [README, CONTRIBUTING].map((file) => ({
      file,
      now: "SECURITY_MODEL.md#not-covered",
      was: "SECURITY_MODEL.md#out-of-scope",
    })),
    was: "## Out of scope",
  },
  ...editsOf(VIDEOS, [
    [
      "another composition",
      fence(
        "console",
        "$ bun x remotion render Launch out/launch.mp4",
        "Rendered docker-doctor --launch"
      ),
    ],
  ]),
];

/** Every edit is true, so no page may get a new problem. */
export const HONEST_EDITS: readonly DocsEdit[] = [
  ...commandsOf(CI, HONEST_COMMANDS),
  ...commandsOf(CONTRIBUTING, HONEST_MAINTAINER_COMMANDS),
  ...HONEST_INPUT_ROWS,
  ...HONEST_TEXTS,
];

type Wrong = readonly [problem: string, name: string, now: string];

const wrongEditsOf = (file: string, facts: readonly Wrong[]): WrongEdit[] =>
  facts.map(([problem, name, now]) => ({ file, name, now, problem }));

/** Every edit is false, so the check has to report it. */
export const WRONG_EDITS: readonly WrongEdit[] = [
  {
    file: SANDBOXES,
    name: "a renamed heading that a page still links to",
    now: "## Check that it works",
    others: [
      {
        file: FAQ,
        now: "[Verify it](/docs/guides/docker-sandboxes#verify-it)",
      },
    ],
    problem: "docker-sandboxes.mdx has no heading #verify-it",
    was: VERIFY,
  },
  ...wrongEditsOf(CI, [
    [
      "docker-doctor has no flag --strict",
      "a flag that does not exist",
      fence("bash", `${NPX} . --strict`),
    ],
    [
      "docker-doctor has no flag -f",
      "a short flag that does not exist, in a pipe",
      fence("console", "$ NO_COLOR=1 docker-doctor . -vf | cat"),
    ],
    [
      "docker-doctor install has no flag --json",
      "a flag of another command",
      fence("sh", "bunx @docker-doctor/cli install --json"),
    ],
    [
      'docker-doctor has no command "scan"',
      "a command that does not exist",
      fence("bash", `${NPX} scan .`),
    ],
    [
      'docker-doctor rules has no command "show"',
      "a subcommand that does not exist",
      fence("bash", "bun packages/docker-doctor/src/cli.ts rules show"),
    ],
  ]),
  ...wrongEditsOf(CONTRIBUTING, [
    [
      'there is no script "docs:rule" in any package.json',
      "a script that does not exist",
      fence("bash", "bun run docs:rule"),
    ],
    [
      'there is no script "docs:rules" in packages/core/package.json',
      "a script of another package",
      fence("bash", "cd packages/core", "bun run --silent docs:rules"),
    ],
    [
      'there is no script "docs:rules" in apps/web/package.json',
      "a script of another package, with --cwd",
      fence("bash", "bun run --cwd apps/web docs:rules"),
    ],
    [
      "kits/doctor does not exist",
      "a link to a folder that does not exist",
      "[kit](https://github.com/PunGrumpy/docker-doctor/tree/main/kits/doctor)",
    ],
    [
      "EXAMPLE.md does not exist",
      "a link to a file in the wrong folder",
      "[example](../EXAMPLE.md)",
    ],
    [
      "leads out of the repository",
      "a link out of the repository",
      "[x](https://github.com/PunGrumpy/docker-doctor/blob/main/../../passwd.md#x)",
    ],
  ]),
  ...wrongEditsOf(FAQ, [
    [
      "the site has no page /docs/guides/ci",
      "a page that does not exist",
      "[CI](/docs/guides/ci)",
    ],
    [
      "the site has no page /ranking",
      "a route that does not exist",
      '<a className="x" href="https://docker-doctor.vercel.app/ranking">ranking</a>',
    ],
    [
      "reference/cli.mdx has no heading #base-line",
      "a heading that does not exist",
      "[Baseline](/docs/reference/cli#base-line)",
    ],
    [
      "has no heading #100%",
      "an anchor that is no valid encoding",
      "[x](#100%)",
    ],
    [
      "../../../../../../../etc/passwd.md#root leads out of the repository",
      "a link from the site out of the repository",
      "[x](../../../../../../../etc/passwd.md#root)",
    ],
    [
      '"docker-doctor/no-root-users" is not a rule',
      "a typo in a rule id",
      "The rule `docker-doctor/no-root-users` reports it.",
    ],
    [
      '"no-bind-mount" is not a rule',
      "a link to a rule that does not exist",
      "[binds](/docs/reference/rules/no-bind-mount)",
    ],
    [
      '"docker-doctor/no-env-values" is not a rule',
      "a rule id in an ignore comment",
      fence(
        "dockerfile",
        "# docker-doctor-ignore docker-doctor/no-env-values -- a placeholder"
      ),
    ],
    [
      '"docker-doctor/no-rooot" is not a rule',
      "a rule id in a command",
      fence("bash", `${NPX} rules explain docker-doctor/no-rooot`),
    ],
    [
      '"docker-doctor/no-rooot" is not a rule',
      "a rule id in a config",
      fence(
        "ts",
        'export default { rules: { "docker-doctor/no-rooot": "off" } };'
      ),
    ],
  ]),
  ...wrongEditsOf(CLI, [
    [
      "docker-doctor install has no flag --strict",
      "a flag that is gone from the table",
      table(
        FLAG_HEADER,
        "| `--agent` | `-a` | Agents. |",
        "| `--global` | `-g` | Everywhere. |",
        "| `--strict` |  | Strict. |"
      ),
    ],
    [
      "the alias of --score is -s",
      "a flag alias",
      table(FLAG_HEADER, "| `--score` | `-c` | The score. |"),
    ],
    [
      "the alias of --baseline is missing",
      "an alias of a flag that has none",
      table(FLAG_HEADER, "| `--baseline` | `-b` | A report. |"),
    ],
    [
      "the default of --fail-on is error",
      "the default of a flag",
      table(
        FLAG_HEADER,
        "| `--fail-on <severity>` |  | `error`, or `warning` (the default). |"
      ),
    ],
    [
      "none of the scans in scripts/cli-facts.ts exited 3",
      "an exit code that does not exist",
      table(
        CODE_HEADER,
        NOTHING_ROW,
        "| `1` | A finding. |",
        "| `3` | Scan incomplete. |"
      ),
    ],
  ]),
  {
    file: CLI,
    isWholePage: true,
    name: "a flag that the table leaves out",
    now: table(FLAG_HEADER, "| `--agent` | `-a` | Agents. |"),
    problem:
      "the table of the flags of docker-doctor install leaves out --global",
  },
  {
    file: CLI,
    isWholePage: true,
    name: "an exit code that the table leaves out",
    now: table(CODE_HEADER, "| `0`, `1` | Complete. |", SIGNALS_ROW),
    problem: "the table of the exit codes leaves out 2",
  },
  {
    file: CLI,
    name: "an exit code of a signal that the table leaves out",
    now: "| `130` / `143` | Interrupted. |",
    problem: "the table of the exit codes leaves out 131",
    was: SIGNALS_ROW,
  },
  {
    file: ACTIONS,
    isWholePage: true,
    name: "an input that the table leaves out",
    now: table(INPUT_HEADER, CONFIG_ROW, VERSION_ROW),
    problem: "the table of the inputs leaves out blocking",
  },
  ...wrongEditsOf(ACTIONS, [
    [
      'the default of blocking is "none"',
      "the default of an Action input",
      table(INPUT_HEADER, "| `blocking` | `error` |"),
    ],
    [
      'the default of comment is "true"',
      "an Action input that is said to have no default",
      table(INPUT_HEADER, "| `comment` | — |"),
    ],
    [
      'the default of comment is "true"',
      "an Action input with a wrong default in quotes",
      table(INPUT_HEADER, '| [`comment`](#inputs) (optional) | `"false"` |'),
    ],
    [
      "the Action has no input fail-on",
      "an input that the Action does not have",
      table(INPUT_HEADER, CONFIG_ROW, VERSION_ROW, "| `fail-on` | `error` |"),
    ],
    [
      "the Action has no output grade",
      "an output that the Action does not have",
      table("| Output |", "| `score` |", "| `label` |", "| `grade` |"),
    ],
  ]),
  ...wrongEditsOf(CONFIGURATION, [
    [
      'Invalid severity "fatal"',
      "a severity in a YAML config",
      yamlConfig("rules:", '  "docker-doctor/no-root-user": fatal'),
    ],
    [
      'Unknown config key "ignores"',
      "a key in a JSON config",
      jsonConfig('  "ignores": { "files": [] }'),
    ],
    [
      "Failed to parse config JSON",
      "a JSON config that does not parse",
      jsonConfig('  "rules": {'),
    ],
  ]),
  {
    file: ROOT_USER,
    name: "the files that a rule applies to",
    now: "- **Applies to** — Dockerfiles",
    problem: "the rule applies to Dockerfiles and Docker Compose files",
    was: "- **Applies to** — Dockerfiles and Docker Compose files",
  },
];
