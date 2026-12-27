/** Checks the numbers, tables, configs and sample outputs of a page. */
import { readdirSync } from "node:fs";
import path from "node:path";

import {
  allRules,
  calculateScore,
  findRuleByName,
  toJsonReport,
} from "../packages/core/src/index";
import type { DiagnosticSeverity } from "../packages/core/src/index";
import { MAX_DEPTH } from "../packages/core/src/parsers/yaml-tokens";
import { REPORT_SCHEMA_VERSION } from "../packages/core/src/report";
import { getScoreBucket, SCORE_BUCKETS } from "../packages/core/src/scoring";
import cliManifest from "../packages/docker-doctor/package.json" with { type: "json" };
import { parseNumberWord } from "./check-rule-count";
import type { CliCommand } from "./cli-facts";
import {
  CLI_COMMANDS,
  readExitCodes,
  readIncompleteExitCode,
} from "./cli-facts";
import { checkAction } from "./docs-action";
import { unknownFlag } from "./docs-commands";
import { checkSamples } from "./docs-samples";
import type { DocParts, Fence, Row, Snippet, Table } from "./docs-text";
import {
  DOCS_DIR,
  GENERATED_RULES_DIR,
  readRepoFile,
  ROOT,
  sentencesOf,
  withoutTicks,
  column,
  objectTo,
  plainCell,
} from "./docs-text";
import { appliesTo } from "./rule-targets";

const CLI_PAGE = `${DOCS_DIR}/reference/cli.mdx`;

const sentenceSnippets = ({ blocks }: DocParts): Snippet[] =>
  blocks.flatMap(({ line, text }) =>
    sentencesOf(text).map((sentence) => ({ line, text: sentence }))
  );

const flagOf = (row: Row): string =>
  plainCell(row, 0).split(/[ =]/u, 1)[0] ?? "";

/** The command that has most of the flags of a table. */
const commandOfTable = ({ rows }: Table): [string, CliCommand] | undefined => {
  const flags = new Set(rows.map(flagOf));

  const [best] = [...CLI_COMMANDS]
    .map((entry) => ({
      entry,
      known: entry[1].options.filter(({ long }) => flags.has(long)).length,
    }))
    .toSorted((left, right) => right.known - left.known);

  return best !== undefined && best.known * 2 > rows.length
    ? best.entry
    : undefined;
};

const DEFAULT_IN_CELL_RES = [
  /`(?<value>[^`]+)` \((?:the )?default\)/gu,
  /`(?<value>[^`]+)` by default/gu,
  /\bdefaults to `(?<value>[^`]+)`/giu,
  /\bdefault(?: is|:) `(?<value>[^`]+)`/giu,
];

const checkFlagRow = (
  row: Row,
  table: Table,
  [name, { options }]: [string, CliCommand]
): Snippet[] => {
  const { cells, line } = row;
  const flag = flagOf(row);
  const option = options.find(({ long }) => long === flag);
  const alias = column(table, /^Alias$/u);

  if (option === undefined) {
    return [{ line, text: unknownFlag(name, flag) }];
  }

  const short = option.short ?? "";

  return [
    ...(alias !== -1 && plainCell(row, alias) !== short
      ? [{ line, text: `the alias of ${flag} is "${short}"` }]
      : []),
    ...DEFAULT_IN_CELL_RES.flatMap((pattern) =>
      objectTo(
        { line, text: cells.slice(1).join(" ") },
        pattern,
        ({ value }) =>
          option.fallback === undefined || value === option.fallback
            ? undefined
            : `the default of ${flag} is ${option.fallback}`
      )
    ),
  ];
};

const checkFlagTables = ({ tables }: DocParts, file: string): Snippet[] => {
  if (file !== CLI_PAGE) {
    return [];
  }

  const flagTables = tables.flatMap((table) => {
    const command =
      column(table, /^(?:Flag|Option)$/u) === 0
        ? commandOfTable(table)
        : undefined;

    return command === undefined ? [] : [{ command, table }];
  });

  const wrong = flagTables.flatMap(({ command, table }) =>
    table.rows.flatMap((row) => checkFlagRow(row, table, command))
  );

  const missing = [...CLI_COMMANDS].flatMap(([name, { options }]) => {
    const own = flagTables.filter(({ command }) => command[0] === name);
    const listed = new Set(own.flatMap(({ table }) => table.rows.map(flagOf)));

    return own.length === 0
      ? []
      : options
          .filter(({ long }) => long !== "--help" && !listed.has(long))
          .map(({ long }) => ({
            line: own[0]?.table.rows[0]?.line ?? 0,
            text: `the flags of docker-doctor ${name} leave out ${long}`,
          }));
  });

  return [...wrong, ...missing];
};

const DEFAULTS = [...CLI_COMMANDS.values()].flatMap(
  ({ argumentDefaults, options }) => [
    ...[...argumentDefaults].map(([name, value]) => ({
      name: `[${name}]`,
      value,
    })),
    ...options.flatMap(({ fallback, long }) =>
      fallback === undefined ? [] : [{ name: long, value: fallback }]
    ),
  ]
);

// The default belongs to the flag or argument that is the subject of the verb,
// or that stands right in front of the brackets.
const defaultRe = (name: string): RegExp => {
  const subject = `\`${RegExp.escape(name)}\`(?: (?:severity|value|flag|argument))?`;

  return new RegExp(
    `${subject}(?:,? which|,? and| is [^\`.;,]*? and)? defaults to \`(?<verb>[^\`]+)\`|${subject} \\(\`(?<bracket>[^\`]+)\` by default\\)|\\bdefault (?:value )?(?:of|for) ${subject} is \`(?<named>[^\`]+)\``,
    "gu"
  );
};

const checkDefaults = (sentences: readonly Snippet[]): Snippet[] =>
  DEFAULTS.flatMap(({ name, value }) =>
    sentences.flatMap((sentence) =>
      objectTo(sentence, defaultRe(name), ({ bracket, named, verb }) =>
        (verb ?? bracket ?? named) === value
          ? undefined
          : `the default of ${name} is ${value}`
      )
    )
  );

// From 126 on, a shell reports how a program ended, whatever program it is.
const FIRST_SHELL_CODE = 126;

const CLI_EXIT_RE =
  /\b(?:docker-doctor|docker doctor|the cli|(?:a|each|every|the) scan) (?:also |always |still |then )?exits? (?:with )?(?:exit )?(?:code )?`?(?<code>\d+)\b/giu;

/** The ways the docs say that docker-doctor could not analyze a file. */
const INCOMPLETE_SCAN_RES = [
  /\bincomplete scans?\b/giu,
  /\bscan (?:is )?incomplete\b/giu,
  /\bfiles? (?:cannot|could not) be (?:analyzed|parsed|read)\b/giu,
  /\bfiles? fail(?:s|ed)? to parse\b/giu,
  /\b(?:cannot|could not) (?:analyze|parse|read)(?: or parse)? (?:a|any|one of the)(?: discovered)? files?\b/giu,
];

const INCOMPLETE = "¤";

const markIncomplete = (text: string): string => {
  let marked = text;

  for (const pattern of INCOMPLETE_SCAN_RES) {
    marked = marked.replaceAll(pattern, INCOMPLETE);
  }

  return marked;
};

const INCOMPLETE_EXIT_RES = [
  /`(?<code>\d+)` (?:for|if|on|when)\b[^`,;¤]*¤/gu,
  /¤[^`.;¤]*\bexits? (?:with )?(?:exit )?(?:code )?`(?<code>\d+)`/gu,
];

// A claim about what does not happen, or about some other file that
// docker-doctor reads.
const OTHER_CLAIM_RE =
  /\b(?:never|not|instead|rather|unless|baseline|config|report|output)\b/iu;

const EARLIER_RELEASE_RE =
  /\b(?:before|earlier|no longer|older|previous|until|used to)\b/iu;

const checkIncompleteExit = (
  { line, text }: Snippet,
  incompleteCode: number
): Snippet[] =>
  EARLIER_RELEASE_RE.test(text)
    ? []
    : INCOMPLETE_EXIT_RES.flatMap((pattern) =>
        [...markIncomplete(text).matchAll(pattern)].flatMap(([claim, code]) =>
          Number(code) === incompleteCode || OTHER_CLAIM_RE.test(claim)
            ? []
            : [
                {
                  line,
                  text: `an incomplete scan exits ${incompleteCode}, not ${code}`,
                },
              ]
        )
      );

/** The tables of the CLI's exit codes, which name its flags. */
const isExitTable = (table: Table): boolean =>
  column(table, /^(?:Exit )?codes?$/iu) === 0 &&
  table.rows.some(({ cells }) =>
    /`--(?:baseline|fail-on)/u.test(cells.join(" "))
  );

const checkExitTable = (
  { rows }: Table,
  codes: ReadonlySet<number>,
  incompleteCode: number
): Snippet[] =>
  rows.flatMap((row) => {
    const { cells, line } = row;
    const listed = (plainCell(row, 0).match(/\d+/gu) ?? []).map(Number);

    const saysIncomplete = sentencesOf(cells.slice(1).join(" "))
      .map(markIncomplete)
      .some(
        (sentence) =>
          sentence.includes(INCOMPLETE) &&
          !/\d/u.test(sentence) &&
          !OTHER_CLAIM_RE.test(sentence)
      );

    return [
      ...listed
        .filter((code) => code < FIRST_SHELL_CODE && !codes.has(code))
        .map((code) => ({ line, text: `the CLI never exits ${code}` })),
      ...(saysIncomplete && !listed.includes(incompleteCode)
        ? [{ line, text: `an incomplete scan exits ${incompleteCode}` }]
        : []),
    ];
  });

const checkExitCodes = async (
  { tables }: DocParts,
  sentences: readonly Snippet[]
): Promise<Snippet[]> => {
  const codes = await readExitCodes();
  const incompleteCode = await readIncompleteExitCode();

  return [
    ...tables
      .filter(isExitTable)
      .flatMap((table) => checkExitTable(table, codes, incompleteCode)),
    ...sentences.flatMap((sentence) => [
      ...objectTo(sentence, CLI_EXIT_RE, ({ code = "" }) =>
        codes.has(Number(code)) || Number(code) >= FIRST_SHELL_CODE
          ? undefined
          : `the CLI never exits ${code}`
      ),
      ...checkIncompleteExit(sentence, incompleteCode),
    ]),
  ];
};

const sourceOf = (dir: string): string =>
  readdirSync(path.join(ROOT, dir), { recursive: true })
    .map(String)
    .filter((file) => /\.[jt]s$/u.test(file))
    .map((file) => readRepoFile(path.join(dir, file)))
    .join("\n");

// chalk reads the variables that force a color.
const VARIABLES_READ = new Set(
  [
    "packages/core/src",
    "packages/docker-doctor/src",
    path.relative(
      ROOT,
      path.dirname(
        Bun.resolveSync("chalk", path.join(ROOT, "packages/docker-doctor"))
      )
    ),
  ].flatMap((dir) => sourceOf(dir).match(/\b[A-Z][A-Z\d_]+\b/gu) ?? [])
);

/** Whether most of the names in a table are known, so it is a table of them. */
const isListOf = (
  names: readonly string[],
  isKnown: (name: string) => boolean
): boolean => names.filter(isKnown).length * 2 > names.length;

const namesIn = (row: Row): string[] =>
  plainCell(row, 0)
    .split(",")
    .map((name) => name.trim().split("=", 1)[0] ?? "");

const checkVariables = ({ tables }: DocParts, file: string): Snippet[] =>
  file === CLI_PAGE
    ? tables
        .filter(
          (table) =>
            column(table, /^Variable$/u) === 0 &&
            isListOf(table.rows.flatMap(namesIn), (name) =>
              VARIABLES_READ.has(name)
            )
        )
        .flatMap(({ rows }) =>
          rows.flatMap((row) =>
            namesIn(row)
              .filter((name) => !VARIABLES_READ.has(name))
              .map((name) => ({
                line: row.line,
                text: `the CLI does not read the variable ${name}`,
              }))
          )
        )
    : [];

const REPORT_FIELDS = Object.keys(
  toJsonReport({
    analyzedFiles: 0,
    baseline: null,
    diagnostics: [],
    failures: [],
    label: null,
    project: { composeFiles: [], dockerfiles: [] },
    score: null,
    suppressed: [],
  })
);

const checkReportFields = ({ tables }: DocParts, file: string): Snippet[] => {
  const rows = tables
    .filter(
      (table) =>
        file === CLI_PAGE &&
        column(table, /^Field$/u) === 0 &&
        isListOf(table.rows.flatMap(namesIn), (name) =>
          REPORT_FIELDS.includes(name)
        )
    )
    .flatMap((table) => table.rows);

  const listed = new Set(rows.flatMap(namesIn));

  return rows.length === 0
    ? []
    : [
        ...rows.flatMap((row) =>
          namesIn(row)
            .filter((name) => !REPORT_FIELDS.includes(name))
            .map((name) => ({
              line: row.line,
              text: `the JSON report has no field ${name}`,
            }))
        ),
        ...REPORT_FIELDS.filter((name) => !listed.has(name)).map((name) => ({
          line: rows[0]?.line ?? 0,
          text: `the fields of the JSON report leave out ${name}`,
        })),
      ];
};

const hasRelease = (changelog: string, version: string): boolean =>
  readRepoFile(changelog).includes(`\n## ${version}\n`);

const CLI_CHANGELOG = "packages/docker-doctor/CHANGELOG.md";

const checkReportVersions = ({ tables }: DocParts, file: string): Snippet[] =>
  tables
    .filter(
      (table) =>
        file === CLI_PAGE &&
        column(table, /^Version$/u) === 0 &&
        column(table, /^Release$/u) === 1
    )
    .flatMap(({ rows }) => {
      const newest = rows.at(-1);

      return [
        ...(newest !== undefined &&
        Number(plainCell(newest, 0)) !== REPORT_SCHEMA_VERSION
          ? [
              {
                line: newest.line,
                text: `the report is at version ${REPORT_SCHEMA_VERSION}`,
              },
            ]
          : []),
        ...rows
          .map((row) => ({ line: row.line, release: plainCell(row, 1) }))
          .filter(
            // The change that adds a version comes before its release.
            ({ release }) =>
              Bun.semver.order(release, cliManifest.version) <= 0 &&
              !hasRelease(CLI_CHANGELOG, release)
          )
          .map(({ line, release }) => ({
            line,
            text: `there is no release ${release}`,
          })),
      ];
    });

const PINS = [
  {
    changelog: CLI_CHANGELOG,
    pattern: /@docker-doctor\/cli@(?<version>\d+\.\d+\.\d+)\b/gu,
  },
  {
    changelog: "kits/docker-doctor/CHANGELOG.md",
    pattern: /docker-doctor-kit:(?<version>\d+\.\d+\.\d+)\b/gu,
  },
];

const checkPins = ({ fences, inlineCode }: DocParts): Snippet[] =>
  [
    ...fences.map(({ code, line }) => ({ line, text: code })),
    ...inlineCode,
  ].flatMap((snippet) =>
    PINS.flatMap(({ changelog, pattern }) =>
      objectTo(snippet, pattern, ({ version = "" }) =>
        hasRelease(changelog, version)
          ? undefined
          : `there is no release ${version}`
      )
    )
  );

const SEVERITIES = ["error", "warning", "info"] as const;

const scoreOf = (severity: DiagnosticSeverity, count: number): number | null =>
  calculateScore(
    Array.from({ length: count }, () => ({
      file: "Dockerfile",
      help: "",
      message: "",
      rule: "",
      severity,
    })),
    1
  ).score;

/** Whether the formula with these numbers gives the scores of the code. */
const givesScores = (
  severity: DiagnosticSeverity,
  penalty: number,
  divisor: number
): boolean =>
  Array.from({ length: 40 }, (_, index) => index + 1).every(
    (count) =>
      scoreOf(severity, count) ===
      Math.round(100 * Math.exp((-count * penalty) / divisor))
  );

const FORMULA_RE = /e\^\(-penalty \/ K\)[^\n]*\bK = (?<divisor>\d+)/u;

const readDivisor = (fences: readonly Fence[]): Snippet | undefined =>
  fences.flatMap(({ code, line }) => {
    const divisor = FORMULA_RE.exec(code)?.groups?.divisor;

    return divisor === undefined ? [] : [{ line, text: divisor }];
  })[0];

// The scores settle how the penalties and K relate, and not each number alone.
const checkFormula = ({ fences, tables }: DocParts): Snippet[] => {
  const divisor = readDivisor(fences);

  const penalties = tables
    .filter(
      (table) =>
        column(table, /^Severity$/u) === 0 && column(table, /^Penalty$/u) === 1
    )
    .flatMap(({ rows }) =>
      rows.flatMap((row) => {
        const severity = SEVERITIES.find((name) => name === plainCell(row, 0));

        return severity === undefined
          ? []
          : [{ line: row.line, penalty: Number(plainCell(row, 1)), severity }];
      })
    );

  if (divisor === undefined || penalties.length === 0) {
    return [];
  }

  const wrong = penalties.filter(
    ({ penalty, severity }) =>
      !givesScores(severity, penalty, Number(divisor.text))
  );

  return wrong.length > 1 && wrong.length === penalties.length
    ? [
        {
          line: divisor.line,
          text: `K = ${divisor.text} does not give the scores of the code`,
        },
      ]
    : wrong.map(({ line, penalty, severity }) => ({
        line,
        text: `a penalty of ${penalty} for ${severity} does not give the scores of the code`,
      }));
};

const LABELS = SCORE_BUCKETS.map(({ label }) => label);
const LABEL = `(?<label>${LABELS.join("|")})`;

const checkThresholds = ({ tables }: DocParts): Snippet[] =>
  tables
    .filter(
      (table) =>
        column(table, /^Label$/u) === 0 && column(table, /^Threshold$/u) === 1
    )
    .flatMap(({ rows }) =>
      rows.flatMap((row) => {
        const index = LABELS.findIndex((label) =>
          plainCell(row, 0).startsWith(label)
        );

        const min = SCORE_BUCKETS[index]?.min ?? 0;

        const expected =
          min === 0
            ? `score < ${SCORE_BUCKETS[index - 1]?.min}`
            : `score >= ${min}`;

        return index === -1 || plainCell(row, 1) === expected
          ? []
          : [{ line: row.line, text: `${LABELS[index]} is ${expected}` }];
      })
    );

const checkLabels = ({ blocks, fences }: DocParts): Snippet[] =>
  [
    ...blocks,
    ...fences.map(({ code, line }) => ({ line, text: code })),
  ].flatMap((snippet) => [
    ...objectTo(
      snippet,
      new RegExp(`\`>= (?<min>\\d+)\` ${LABEL}`, "gu"),
      ({ label, min }) => {
        const bucket = SCORE_BUCKETS.find((entry) => entry.label === label);

        return Number(min) === bucket?.min
          ? undefined
          : `${label} starts at ${bucket?.min}`;
      }
    ),
    ...objectTo(
      snippet,
      new RegExp(`\\b(?<score>\\d+) ?/ ?100 ${LABEL}`, "gu"),
      ({ label, score }) =>
        getScoreBucket(Number(score)).label === label
          ? undefined
          : `a score of ${score} is ${getScoreBucket(Number(score)).label}`
    ),
  ]);

const SEVERITY_COUNT_RE =
  /\b(?:By default|Out of the box),? (?<count>\w+) rules (?:are|default to|have|report) `(?<severity>error|info|warning)`/gu;

const checkSeverityCounts = (sentences: readonly Snippet[]): Snippet[] =>
  sentences.flatMap((sentence) =>
    objectTo(sentence, SEVERITY_COUNT_RE, ({ count = "", severity }) => {
      const actual = allRules.filter(
        ({ defaultSeverity }) => defaultSeverity === severity
      ).length;

      return (parseNumberWord(count) ?? Number(count)) === actual
        ? undefined
        : `${actual} rules have ${severity} severity`;
    })
  );

const NESTING_RE =
  /\bCompose file whose values nest more than (?<limit>[\d,]+) levels/gu;

const checkNesting = (sentences: readonly Snippet[]): Snippet[] =>
  sentences.flatMap((sentence) =>
    objectTo(sentence, NESTING_RE, ({ limit = "" }) =>
      Number(limit.replaceAll(",", "")) === MAX_DEPTH
        ? undefined
        : `a Compose file can nest ${MAX_DEPTH} levels`
    )
  );

const NODE_FLOOR = cliManifest.engines.node.slice(">=".length);

const NODE_NEED_RE =
  /\b(?:docker-doctor|the CLI)\b[^`.;,:()]{0,40}\b(?:needs|requires) (?:at least )?Node\.js (?<version>\d+(?:\.\d+)*)/giu;

const NODE_CELL_RE =
  /^Node\.js (?<version>\d+(?:\.\d+)*) or (?:later|newer)$/gu;

const objectToNode = ({
  version = "",
}: Record<string, string>): string | undefined =>
  version === NODE_FLOOR || `${version}.0` === NODE_FLOOR
    ? undefined
    : `the CLI needs Node.js ${NODE_FLOOR}`;

const checkNodeVersion = (
  { tables }: DocParts,
  sentences: readonly Snippet[]
): Snippet[] => [
  ...sentences.flatMap((sentence) =>
    objectTo(sentence, NODE_NEED_RE, objectToNode)
  ),
  ...tables.flatMap((table) => {
    const own = column(table, /^docker-doctor$/iu);

    return table.rows.flatMap((row) =>
      objectTo(
        { line: row.line, text: plainCell(row, own) },
        NODE_CELL_RE,
        objectToNode
      )
    );
  }),
];

const checkRulePage = ({ blocks }: DocParts, file: string): Snippet[] => {
  const rule = file.startsWith(`${GENERATED_RULES_DIR}/`)
    ? findRuleByName(path.posix.basename(file, ".mdx"))
    : undefined;

  if (rule === undefined) {
    return [];
  }

  const facts = new Map<string, string>([
    ["Applies to", appliesTo(rule)],
    ["Category", rule.category],
    ["Default severity", rule.defaultSeverity],
  ]);

  return blocks.flatMap((block) =>
    objectTo(
      block,
      /^- \*\*(?<title>[^*]+)\*\* — (?<value>.+)$/gu,
      ({ title = "", value = "" }) => {
        const fact = facts.get(title);

        return fact === undefined || withoutTicks(value) === fact
          ? undefined
          : `${title} is ${fact}`;
      }
    )
  );
};

/** What a page says that the code says is wrong. */
export const checkFacts = async (
  parts: DocParts,
  file: string
): Promise<Snippet[]> => {
  const sentences = sentenceSnippets(parts);

  const measured = await Promise.all([
    checkExitCodes(parts, sentences),
    checkSamples(parts, sentences),
  ]);

  return [
    ...measured.flat(),
    ...checkDefaults(sentences),
    ...checkFlagTables(parts, file),
    ...checkFormula(parts),
    ...checkAction(parts, file),
    ...checkLabels(parts),
    ...checkNesting(sentences),
    ...checkNodeVersion(parts, sentences),
    ...checkPins(parts),
    ...checkReportFields(parts, file),
    ...checkReportVersions(parts, file),
    ...checkRulePage(parts, file),
    ...checkSeverityCounts(sentences),
    ...checkThresholds(parts),
    ...checkVariables(parts, file),
  ];
};
