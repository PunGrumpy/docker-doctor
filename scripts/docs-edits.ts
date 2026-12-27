/** Edits of the docs that `check-docs.test.ts` tries, one at a time. */

export interface DocsEdit {
  readonly file: string;
  readonly name: string;
  /** What the edit writes. */
  readonly now: string;
  /** A whole page with the edit, for a fact that new text cannot take away. */
  readonly page?: string;
  /** The edit as text of its own, when `now` is a part of a table or a line. */
  readonly standalone?: string;
  /** What it replaces. Without it, `now` is new text at the end of the page. */
  readonly was?: string;
}

export interface WrongEdit extends DocsEdit {
  /** A part of the problem that the check has to report. */
  readonly problem: string;
}

const README = "README.md";
const CONTRIBUTING = ".github/CONTRIBUTING.md";
const VIDEOS = "packages/videos/README.md";
const DOCS = "apps/web/content/docs";
const ACTIONS = `${DOCS}/guides/github-actions.mdx`;
const CI = `${DOCS}/guides/ci-and-git-hooks.mdx`;
const CLI = `${DOCS}/reference/cli.mdx`;
const CONFIGURATION = `${DOCS}/reference/configuration.mdx`;
const FAQ = `${DOCS}/guides/faq.mdx`;
const INTRODUCTION = `${DOCS}/index.mdx`;
const SANDBOXES = `${DOCS}/guides/docker-sandboxes.mdx`;
const SCORING = `${DOCS}/reference/scoring.mdx`;
const START = `${DOCS}/guides/getting-started.mdx`;

const fence = (lang: string, ...lines: readonly string[]): string =>
  ["```".concat(lang), ...lines, "```"].join("\n");

const table = (...rows: readonly string[]): string => {
  const [header = "", ...body] = rows;
  const rule = header.replaceAll(/[^|]+/gu, " --- ");

  return [header, rule, ...body].join("\n");
};

/** An expression of GitHub Actions. */
const expression = (text: string): string => `\${{ ${text} }}`;

const NPX = "npx @docker-doctor/cli@latest";

const SMALL_DOCKERFILE = fence(
  "dockerfile",
  "FROM node:22-slim",
  "WORKDIR /app",
  "COPY . .",
  "RUN npm ci",
  'CMD ["node", "server.js"]'
);

const FIXED_DOCKERFILE = fence(
  "dockerfile",
  "FROM node:22-slim",
  "WORKDIR /app",
  "COPY package.json package-lock.json ./",
  "RUN npm ci",
  "COPY . .",
  'CMD ["node", "server.js"]'
);

const CONFIG_FILES = [
  "docker-doctor.config.ts",
  "docker-doctor.config.mts",
  "docker-doctor.config.cts",
  "docker-doctor.config.js",
  "docker-doctor.config.mjs",
  "docker-doctor.config.cjs",
  "docker-doctor.config.json",
  "docker-doctor.config.yaml",
  "docker-doctor.config.yml",
  "package.json",
];

const orderedList = (names: readonly string[]): string =>
  names.map((name, index) => `${index + 1}. \`${name}\``).join("\n");

const SCORE_SENTENCE = "take that Dockerfile's score from `77` to `87`";
const FLAG_HEADER = "| Flag | Alias |";
const NO_STRICT_FLAG = "has no flag --strict";

/** Shell that the first version of this check refused, and more like it. */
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
  "# docker-doctor reads the config first",
  `${NPX} . --verbose # docker-doctor --colors is not a flag`,
  `if ! ${NPX} . --score; then echo "docker-doctor --failed"; fi`,
  `docker run --rm --platform linux/amd64 -v "$PWD:/work" node:22 npx --yes @docker-doctor/cli@latest /work`,
  `for dir in services/*; do ${NPX} "$dir"; done`,
  "npx --package @docker-doctor/cli docker-doctor services",
  "npm install --save-dev @docker-doctor/cli\ndocker build --no-cache --target build .",
  `cat > notes.txt <<'EOF'\ndocker-doctor --later is only text here\nEOF`,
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

const HONEST_TEXTS: readonly DocsEdit[] = [
  {
    file: ACTIONS,
    name: "a step whose name is a sentence about docker-doctor",
    now: fence(
      "yaml",
      "- name: Run docker-doctor on every pull request",
      "  uses: PunGrumpy/docker-doctor@v1",
      "  with:",
      "    config: .github/docker-doctor.config.json"
    ),
  },
  {
    file: FAQ,
    name: "the exit code of a container",
    now: "The container exits with code `137` when it runs out of memory.",
  },
  {
    file: CI,
    name: "a table of the exit codes of a container",
    now: table(
      "| Exit code | Meaning |",
      "| `125` | The daemon could not start the container. |",
      "| `64` | The program was used in a wrong way. |"
    ),
  },
  {
    file: CI,
    name: "a scan that the runner kills",
    now: "When the runner runs out of memory, the scan exits `137`.",
  },
  {
    file: CLI,
    name: "an exit code that a scan does not have",
    now: "An incomplete scan never exits `1`, whatever `--fail-on` says.",
  },
  {
    file: CLI,
    name: "a baseline that could not be read",
    now: "The scan exits `1` when a baseline file could not be read.",
  },
  {
    file: CLI,
    name: "an exit code of an earlier release",
    now: "Before 0.6.0, an incomplete scan exits `1`.",
  },
  {
    file: CLI,
    name: "an incomplete scan in other words",
    now: "A scan that skipped a file it could not parse ends with `2`.",
    was: "still exits `2` when a file could not be analyzed.",
  },
  {
    file: CONTRIBUTING,
    name: "a script of one workspace package",
    now: "Build the CLI with `bun run --filter @docker-doctor/cli build`.",
  },
  {
    file: CONTRIBUTING,
    name: "a file and a program that bun runs",
    now: "Run `bun run scripts/check-rule-count.ts`, then `bun run turbo --version`.",
  },
  {
    file: CONTRIBUTING,
    name: "a file that only a build writes",
    now: "The build writes `packages/docker-doctor/dist/cli.mjs`.",
  },
  {
    file: CONTRIBUTING,
    name: "a file that the reader is about to write",
    now: "Name the file `packages/core/src/rules/my-rule.ts`, or after its category.",
  },
  {
    file: CONTRIBUTING,
    name: "a link to a heading of another file",
    now: "See [the scope](../SECURITY_MODEL.md#out-of-scope).",
  },
  {
    file: `${DOCS}/guides/comparison.mdx`,
    name: "a script of the reader's own project",
    now: "Run `bun run bundle` in a builder stage, and copy `packages/api/dist`.",
  },
  {
    file: `${DOCS}/guides/comparison.mdx`,
    name: "names that look like rules",
    now: "Set `no-new-privileges` and `read-only`, and keep `no-log-init`.",
  },
  {
    file: `${DOCS}/guides/comparison.mdx`,
    name: "a flag of another tool with the name of one of ours",
    now: "The scanner grype has a `--fail-on high` flag of its own.",
  },
  {
    file: README,
    name: "other words around the two scores",
    now: "take that Dockerfile's score from `77` up to `87`",
    standalone: `### Example\n\n${SMALL_DOCKERFILE}\n\nWith a \`.dockerignore\`:\n\n${FIXED_DOCKERFILE}\n\nThe score climbs from \`77\` up to \`87\`.`,
    was: SCORE_SENTENCE,
  },
  {
    file: README,
    name: "no scores at all",
    now: "take that Dockerfile up a notch",
    was: SCORE_SENTENCE,
  },
  {
    file: CONFIGURATION,
    name: "a text fence at the end",
    now: fence("text", "services/", "  api/Dockerfile", "  web/Dockerfile"),
  },
  {
    file: CONFIGURATION,
    name: "a sentence before the list of config files",
    now: `The first match wins.\n\n${orderedList(CONFIG_FILES)}`,
  },
  {
    file: CONFIGURATION,
    name: "steps that name one config file each",
    now: "1. Delete `docker-doctor.config.js`.\n2. Create `docker-doctor.config.ts`.\n3. Run the scan again.",
  },
  {
    file: START,
    name: "a text fence before the sample",
    now: `${fence("text", "$ ls", "Dockerfile")}\n\n## Read the output`,
    was: "## Read the output",
  },
  {
    file: START,
    name: "a sample with a part left out",
    now: `A scan of \`packages/docker-doctor/test/fixtures/with-error\` prints:\n\n${fence("text", "All 3 issues", "...", "84 / 100 Good ✅")}`,
  },
  {
    file: START,
    name: "a sample of a project that the page does not show",
    now: `## Another project\n\n${fence("text", "All 12 issues", "", "Security › 4 issues")}`,
  },
  {
    file: FAQ,
    name: "the severity counts in other words",
    now: "Out of the box four rules default to `error` severity",
    was: "Out of the box four rules have `error` severity",
  },
  {
    file: FAQ,
    name: "the severities of one sample",
    now: "In this file two rules have `error` severity.",
  },
  {
    file: FAQ,
    name: "another version of Node.js that works",
    now: "Node.js 24.11 also works.",
  },
  {
    file: FAQ,
    name: "what another tool needs",
    now: "Vite needs Node.js 20.19 or later.",
  },
  {
    file: ACTIONS,
    name: "a sentence before the list of outputs",
    now: "## Outputs\n\nLater steps can read what the scan found.",
    was: "## Outputs",
  },
  {
    file: ACTIONS,
    name: "outputs of another step",
    now: fence(
      "yaml",
      `- run: echo ${expression("steps.build.outputs.digest")}`
    ),
  },
  {
    file: CLI,
    name: "the default in other words",
    now: "`--fail-on` takes a severity and defaults to `error`.",
  },
  {
    file: CLI,
    name: "the defaults of rules next to a flag",
    now: "With `--fail-on error`, rules that default to `warning` do not fail the scan.",
  },
  {
    file: CLI,
    name: "two tables for the flags of one command",
    now: `${table("| Flag | Alias | Description |", "| `--global` | `-g` | For the whole machine. |")}\n\n${table("| Flag | Alias | Description |", "| `--agent <agents...>` | `-a` | For these agents. |")}`,
  },
  {
    file: CLI,
    name: "a table of the fields of one finding",
    now: table(
      "| Field | Meaning |",
      "| `rule` | The key of the rule. |",
      "| `line` | The line, when it is known. |"
    ),
  },
  {
    file: SCORING,
    name: "a K that an earlier release had",
    now: "The previous `K = 40` was too harsh.",
  },
  {
    file: CONFIGURATION,
    name: "how deep another parser goes",
    now: "The parser that Compose uses stops at 10,000 levels.",
  },
  {
    file: SANDBOXES,
    name: "a renamed heading that no page links to",
    now: "## Check that it works",
    was: "## Verify it",
  },
  {
    file: SANDBOXES,
    name: "links to files that the site serves",
    now: "See [the index](/llms.txt), [this page](/docs/guides/faq.md) and [the map](/sitemap.xml).",
  },
  {
    file: VIDEOS,
    name: "another composition",
    now: fence(
      "console",
      "$ bun x remotion render Launch out/launch.mp4",
      "Rendered docker-doctor --launch"
    ),
  },
];

/** Every edit is true, so every page has to stay without a problem. */
export const HONEST_EDITS: readonly DocsEdit[] = [
  ...HONEST_COMMANDS.map((command) => ({
    file: CI,
    name: `the command ${JSON.stringify(command)}`,
    now: fence("bash", command),
  })),
  ...HONEST_FLAGS.map((flag) => ({
    file: FAQ,
    name: `the flag ${flag}`,
    now: `Pass \`${flag}\` when you need it.`,
  })),
  ...HONEST_TEXTS,
];

/** Every edit is false, so the check has to report it. */
export const WRONG_EDITS: readonly WrongEdit[] = [
  {
    file: CI,
    name: "a flag that does not exist",
    now: `${NPX} . --strict`,
    problem: NO_STRICT_FLAG,
    standalone: fence("bash", `${NPX} . --strict`),
    was: "npx --yes @docker-doctor/cli@latest . --verbose",
  },
  {
    file: CLI,
    name: "a flag that is gone from the table",
    now: "| `--strict` |  |",
    problem: NO_STRICT_FLAG,
    standalone: table(
      FLAG_HEADER,
      "| `--agent` | `-a` |",
      "| `--global` | `-g` |",
      "| `--strict` |  |"
    ),
    was: "| `--no-config` |  |",
  },
  {
    file: CLI,
    name: "a flag that the table leaves out",
    now: "| `--help` | `-h` | Print usage. |",
    page: table(FLAG_HEADER, "| `--agent` | `-a` |"),
    problem: "leave out --global",
    was: "| `--global` | `-g` | Install into each agent's global skills directory (e.g. `~/.claude/skills`) instead of the current project |",
  },
  {
    file: CLI,
    name: "a flag alias",
    now: "| `--score` | `-c` |",
    problem: 'the alias of --score is "-s"',
    standalone: table(
      FLAG_HEADER,
      "| `--score` | `-c` |",
      "| `--json` | `-j` |"
    ),
    was: "| `--score` | `-s` |",
  },
  {
    file: CLI,
    name: "a value that a flag does not take",
    now: `${NPX} . --fail-on warn`,
    problem: '--fail-on does not take "warn"',
    standalone: fence("bash", `${NPX} . --fail-on warn`),
    was: `${NPX} . --fail-on warning`,
  },
  {
    file: CLI,
    name: "a command that does not exist",
    now: `${NPX} scan .`,
    problem: '"scan" is not a command',
    standalone: fence("bash", `${NPX} scan .`),
    was: `${NPX} . --score`,
  },
  {
    file: CLI,
    name: "an exit code that does not exist",
    now: "The scan exits with code `3`.",
    problem: "the CLI never exits 3",
  },
  {
    file: CLI,
    name: "the row of an exit code",
    now: "| `3` | Scan incomplete",
    problem: "the CLI never exits 3",
    standalone: table(
      "| Code | Meaning |",
      "| `1` | A finding at the `--fail-on` severity. |",
      "| `3` | Scan incomplete. |"
    ),
    was: "| `2` | Scan incomplete",
  },
  {
    file: CLI,
    name: "two rows of exit codes the wrong way round",
    now: "| `1` | Scan incomplete",
    problem: "an incomplete scan exits 2",
    standalone: table(
      "| Code | Meaning |",
      "| `2` | A finding at the `--fail-on` severity. |",
      "| `1` | Scan incomplete. |"
    ),
    was: "| `2` | Scan incomplete",
  },
  {
    file: CLI,
    name: "the exit code after a file that failed",
    now: "still exits `1` when a file could not be analyzed",
    problem: "an incomplete scan exits 2, not 1",
    was: "still exits `2` when a file could not be analyzed",
  },
  {
    file: CI,
    name: "the exit code of an incomplete scan",
    now: "An incomplete scan still exits `1`.",
    problem: "an incomplete scan exits 2, not 1",
    was: "An incomplete scan still exits `2`.",
  },
  {
    file: CLI,
    name: "the default of --fail-on in the table",
    now: "`error`, `warning` (the default), `info`, or `none`.",
    problem: "the default of --fail-on is error",
    standalone: table(
      "| Flag | Description |",
      "| `--fail-on <severity>` | `error`, or `warning` (the default). |"
    ),
    was: "`error` (the default), `warning`, `info`, or `none`.",
  },
  {
    file: CI,
    name: "the default of --fail-on in a sentence",
    now: "the `--fail-on` severity, which defaults to `warning`.",
    problem: "the default of --fail-on is error",
    was: "the `--fail-on` severity, which defaults to `error`.",
  },
  {
    file: CLI,
    name: "the default directory",
    now: "`[dir]` is the directory to scan and defaults to `./docker`.",
    problem: "the default of [dir] is .",
    was: "`[dir]` is the directory to scan and defaults to `.`.",
  },
  {
    file: CLI,
    name: "an environment variable",
    now: "| `NOCOLOR` | Disable",
    problem: "does not read the variable NOCOLOR",
    standalone: table(
      "| Variable | Effect |",
      "| `NOCOLOR` | No colors. |",
      "| `FORCE_COLOR=0` | No colors. |",
      "| `CI` | No questions. |"
    ),
    was: "| `NO_COLOR` | Disable",
  },
  {
    file: CLI,
    name: "a field of the JSON report",
    now: "| `failed` | Files",
    problem: "has no field failed",
    standalone: table(
      "| Field | Meaning |",
      "| `score`, `label` | The score. |",
      "| `failed` | The files. |"
    ),
    was: "| `failures` | Files",
  },
  {
    file: CLI,
    name: "the version of the JSON report",
    now: "| 9 | 0.11.0 |",
    problem: "the report is at version 8",
    standalone: table(
      "| Version | Release | Change |",
      "| 9 | 0.11.0 | Added `fingerprint`. |"
    ),
    was: "| 8 | 0.11.0 |",
  },
  {
    file: CLI,
    name: "the nesting limit of a Compose file",
    now: "A Compose file whose values nest more than 500 levels deep",
    problem: "can nest 250 levels",
    was: "A Compose file whose values nest more than 250 levels deep",
  },
  {
    file: CI,
    name: "a release that was never made",
    now: "npx --yes @docker-doctor/cli@0.13.7 . --verbose",
    problem: "there is no release 0.13.7",
    standalone: fence("bash", "npx --yes @docker-doctor/cli@0.13.7 ."),
    was: "npx --yes @docker-doctor/cli@0.13.1 . --verbose",
  },
  {
    file: CONFIGURATION,
    name: "a typo in a rule id",
    now: "`no-root-users` points at the last `USER`",
    problem: '"no-root-users" is not a rule',
    was: "`no-root-user` points at the last `USER`",
  },
  {
    file: START,
    name: "a rule id with one other word",
    now: "`no-admin-user` leaves `user: root` on a job alone",
    problem: '"no-admin-user" is not a rule',
    was: "`no-root-user` leaves `user: root` on a job alone",
  },
  {
    file: FAQ,
    name: "a rule id in an ignore comment",
    now: "# docker-doctor-ignore no-env-values --",
    problem: '"no-env-values" is not a rule',
    standalone: fence(
      "dockerfile",
      "# docker-doctor-ignore no-env-values -- a placeholder"
    ),
    was: "# docker-doctor-ignore no-secrets-in-env --",
  },
  {
    file: SANDBOXES,
    name: "a page that does not exist",
    now: "[`no-broad-bind-mount`](/docs/reference/rules/no-bind-mount)",
    problem: "the site has no page /docs/reference/rules/no-bind-mount",
    was: "[`no-broad-bind-mount`](/docs/reference/rules/no-broad-bind-mount)",
  },
  {
    file: FAQ,
    name: "a heading that does not exist",
    now: "[Baseline](/docs/reference/cli#base-line)",
    problem: "has no heading #base-line",
    was: "[Baseline](/docs/reference/cli#baseline)",
  },
  {
    file: CONFIGURATION,
    name: "the order of the config files",
    now: "1. `docker-doctor.config.mts`\n2. `docker-doctor.config.ts`",
    problem:
      "the CLI looks for docker-doctor.config.ts, docker-doctor.config.mts",
    standalone: orderedList(CONFIG_FILES.toReversed()),
    was: "1. `docker-doctor.config.ts`\n2. `docker-doctor.config.mts`",
  },
  {
    file: CONFIGURATION,
    name: "a severity in a config sample",
    now: '"docker-doctor/no-root-user": "fatal"',
    problem: "Invalid configuration in /repo/docker-doctor.config",
    standalone: fence(
      "yaml",
      "# docker-doctor.config.yaml",
      "rules:",
      '  "docker-doctor/no-root-user": fatal'
    ),
    was: '"docker-doctor/no-root-user": "error"',
  },
  {
    file: CONFIGURATION,
    name: "a warning about a config key",
    now: '. docker-doctor ignores it. Did you mean "rule"?',
    problem: "the CLI prints: Unknown config key",
    standalone: fence(
      "text",
      'Warning: Unknown config key "rulez" in /repo/docker-doctor.config.json. docker-doctor ignores it. Did you mean "rule"?'
    ),
    was: '. docker-doctor ignores it. Did you mean "rules"?',
  },
  {
    file: CONFIGURATION,
    name: "the version of Node.js that the CLI needs",
    now: "The CLI needs Node.js 20.18 or later.",
    problem: "the CLI needs Node.js 22.18.0",
    was: "The CLI needs Node.js 22.18 or later.",
  },
  {
    file: SCORING,
    name: "a penalty",
    now: "| `warning` | 5       |",
    problem: "a penalty of 5 for warning",
    standalone: `${table("| Severity | Penalty |", "| `error` | 10 |", "| `warning` | 5 |")}\n\n${fence("text", "score = round(100 * e^(-penalty / K))   // K = 70")}`,
    was: "| `warning` | 4       |",
  },
  {
    file: SCORING,
    name: "the K of the formula",
    now: "// K = 60",
    page: `${fence("text", "score = round(100 * e^(-penalty / K))   // K = 60")}\n\n${table("| Severity | Penalty |", "| `error` | 10 |", "| `warning` | 4 |")}`,
    problem: "K = 60 does not give the scores of the code",
    was: "// K = 70",
  },
  {
    file: SCORING,
    name: "a threshold",
    now: "| score >= 80 |",
    problem: "Good is score >= 75",
    standalone: table("| Label | Threshold |", "| Good ✅ | score >= 80 |"),
    was: "| score >= 75 |",
  },
  {
    file: README,
    name: "a threshold in a sentence",
    now: "`>= 70` Good",
    problem: "Good starts at 75",
    was: "`>= 75` Good",
  },
  {
    file: README,
    name: "the scores of the two Dockerfiles",
    now: "take that Dockerfile's score from `77` to `97`",
    problem: "the score goes from 77 to 87",
    standalone: `### Example\n\n${SMALL_DOCKERFILE}\n\nWith a \`.dockerignore\`:\n\n${FIXED_DOCKERFILE}\n\nThe score goes from \`77\` to \`97\`.`,
    was: SCORE_SENTENCE,
  },
  {
    file: START,
    name: "the score of a sample",
    now: "82 / 100 Good ✅",
    problem: 'the scan does not print "82 / 100 Good ✅"',
    standalone: `A scan of \`packages/docker-doctor/test/fixtures/with-error\` prints:\n\n${fence("text", "82 / 100 Good ✅")}`,
    was: "84 / 100 Good ✅",
  },
  {
    file: INTRODUCTION,
    name: "the findings of a sample",
    now: "  Performance › 3 issues",
    problem: 'the scan does not print "Performance › 3 issues"',
    standalone: `### Sample\n\n${SMALL_DOCKERFILE}\n\n${fence("text", "Performance › 3 issues")}`,
    was: "  Performance › 2 issues",
  },
  {
    file: FAQ,
    name: "how many rules have error severity",
    now: "Out of the box five rules have `error` severity",
    problem: "4 rules have error severity",
    was: "Out of the box four rules have `error` severity",
  },
  {
    file: ACTIONS,
    name: "the default of an Action input",
    now: "| `blocking` | `error` |",
    problem: 'the default of blocking is "none"',
    standalone: table("| Input | Default |", "| `blocking` | `error` |"),
    was: "| `blocking` | `none` |",
  },
  {
    file: ACTIONS,
    name: "an input that the Action does not have",
    now: "    fail-on: error #",
    problem: "the Action has no input fail-on",
    standalone: fence(
      "yaml",
      "- uses: PunGrumpy/docker-doctor@v1",
      "  with:",
      "    fail-on: error"
    ),
    was: "    blocking: error #",
  },
  {
    file: ACTIONS,
    name: "an output that the Action does not have",
    now: "steps.doctor.outputs.grade",
    problem: "the Action has no output grade",
    standalone: fence(
      "yaml",
      "- uses: PunGrumpy/docker-doctor@v1",
      "  id: doctor",
      `- run: echo ${expression("steps.doctor.outputs.grade")}`
    ),
    was: "steps.doctor.outputs.score",
  },
  {
    file: `${DOCS}/guides/coding-agents.mdx`,
    name: "an agent id",
    now: "install --agent claude cursor",
    problem: '"claude" is not an agent id',
    standalone: fence("bash", `${NPX} install --agent claude cursor`),
    was: "install --agent claude-code cursor",
  },
  {
    file: `${DOCS}/reference/rules/no-root-user.mdx`,
    name: "the files that a rule applies to",
    now: "- **Applies to** — Dockerfiles",
    problem: "Applies to is Dockerfiles and Docker Compose files",
    was: "- **Applies to** — Dockerfiles and Docker Compose files",
  },
  {
    file: CONTRIBUTING,
    name: "a script that does not exist",
    now: "`bun run docs:rule`",
    problem: 'there is no script "docs:rule"',
    was: "`bun run docs:rules`",
  },
  {
    file: CONTRIBUTING,
    name: "a path that does not exist",
    now: "`scripts/rule-pages-content.ts`",
    problem: "scripts/rule-pages-content.ts does not exist",
    was: "`scripts/rule-page-content.ts`",
  },
  {
    file: README,
    name: "a link to a folder that does not exist",
    now: "https://github.com/PunGrumpy/docker-doctor/tree/main/kits/doctor",
    problem: "kits/doctor does not exist",
    standalone:
      "[kit](https://github.com/PunGrumpy/docker-doctor/tree/main/kits/doctor)",
    was: "https://github.com/PunGrumpy/docker-doctor/tree/main/kits/docker-doctor",
  },
  {
    file: VIDEOS,
    name: "a composition that does not exist",
    now: "bun x remotion render DockerDoctors",
    problem: 'there is no composition "DockerDoctors"',
    standalone: fence("console", "$ bun x remotion render DockerDoctors"),
    was: "bun x remotion render DockerDoctor",
  },
];
