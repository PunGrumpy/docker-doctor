import { setImmediate as nextTurn, setTimeout } from "node:timers/promises";

import type {
  BaselineCounts,
  Diagnostic,
  ProjectInfo,
  RuleCategory,
  SuppressedDiagnostic,
} from "@docker-doctor/core";
import { findRule } from "@docker-doctor/core";
import chalk from "chalk";

import { sanitizeMessage, sanitizeTerminalLine } from "../agents/sanitize";
import { cursorUp, HIDE_CURSOR, SHOW_CURSOR } from "../terminal-control";
import { hasText } from "../text";
import type { MaskedFiles } from "./mask-files";

// A scan run with --baseline: how it compares with the saved report, and
// which of its findings the report does not have.
interface TerminalBaseline {
  counts: BaselineCounts;
  fresh: ReadonlySet<Diagnostic>;
}

const isLineNumber = (line: number | undefined): line is number =>
  line !== undefined && line !== 0 && !Number.isNaN(line);

const printCodeFrame = (
  lines: string[] | undefined,
  line: number | undefined,
  severityColor: (msg: string) => string
): void => {
  if (lines === undefined || !isLineNumber(line)) {
    return;
  }

  const start = Math.max(1, line - 1);
  const end = Math.min(lines.length, line + 1);

  for (let i = start; i <= end; i += 1) {
    const rawLine = sanitizeTerminalLine(lines[i - 1]);
    const isTarget = i === line;
    const lineNumberStr = String(i).padStart(5, " ");

    if (isTarget) {
      console.log(
        `  ${severityColor(">")} ${chalk.bold(lineNumberStr)} │ ${chalk.white(rawLine)}`
      );
    } else {
      console.log(`    ${chalk.dim(lineNumberStr)} │ ${chalk.dim(rawLine)}`);
    }
  }

  console.log();
};

const printDiscoveredFiles = (project: ProjectInfo): void => {
  console.log(`\nDiscovered Files:`);
  console.log(
    `  Dockerfile(s): ${project.dockerfiles.length ? project.dockerfiles.map((f) => chalk.cyan(sanitizeTerminalLine(f))).join(", ") : chalk.dim("None")}`
  );
  console.log(
    `  Compose file(s):  ${project.composeFiles.length ? project.composeFiles.map((f) => chalk.cyan(sanitizeTerminalLine(f))).join(", ") : chalk.dim("None")}`
  );
};

const printMigrationWarning = (diagnostics: Diagnostic[]): void => {
  const findingsByRule = new Map<
    string,
    { count: number; files: Set<string> }
  >();

  for (const d of diagnostics) {
    const findings = findingsByRule.get(d.rule) ?? {
      count: 0,
      files: new Set<string>(),
    };

    findings.count += 1;
    findings.files.add(d.file);
    findingsByRule.set(d.rule, findings);
  }

  const migrationRules = [...findingsByRule].filter(
    ([, { count }]) => count >= 5
  );

  if (migrationRules.length > 0) {
    console.log();
    console.log(
      `  ${chalk.yellow("⚠ Migration-scale change: sample before you sweep")}`
    );

    for (const [rule, { count, files }] of migrationRules) {
      const fileWord = files.size === 1 ? "file" : "files";
      console.log(
        `    ${chalk.cyan(rule)} ×${count} across ${files.size} ${fileWord}`
      );
    }

    console.log(
      `    Fixing all of them at once is hard to review and prone to`
    );
    console.log(
      `    subtle mistakes across the whole repo. Fix a representative`
    );
    console.log(
      `    few first and confirm the recipe holds. Then get the code`
    );
    console.log(`    owner's sign-off before changing the rest.`);
    console.log(`    Scope it down one area at a time: docker-doctor <path>`);
  }
};

const FAILING_LIST_LIMIT = 10;

const SEVERITY_COLORS: Record<
  Diagnostic["severity"],
  (text: string) => string
> = {
  error: chalk.red,
  info: chalk.cyan,
  warning: chalk.yellow,
};

const printFailing = (failing: readonly Diagnostic[]): void => {
  if (failing.length === 0) {
    return;
  }

  const heading =
    failing.length === 1
      ? "1 finding failed the scan:"
      : `${failing.length} findings failed the scan:`;

  console.log(`\n  ${chalk.bold(heading)}`);

  for (const d of failing.slice(0, FAILING_LIST_LIMIT)) {
    const file = sanitizeTerminalLine(d.file);
    const location = isLineNumber(d.line) ? `${file}:${d.line}` : file;
    const severity = SEVERITY_COLORS[d.severity](d.severity);

    console.log(`    ${location}  ${severity}  ${chalk.dim(d.rule)}`);
  }

  if (failing.length > FAILING_LIST_LIMIT) {
    console.log(`    and ${failing.length - FAILING_LIST_LIMIT} more`);
  }
};

const printCategorySummary = (
  diagnostics: Diagnostic[],
  categoryIssueCounts: Record<string, number>,
  failing: readonly Diagnostic[]
): void => {
  const total =
    diagnostics.length === 1
      ? `${chalk.bold(1)} issue`
      : `All ${chalk.bold(diagnostics.length)} issues`;

  console.log(`\n  ${total}\n`);

  const categories = [
    "Security",
    "Performance",
    "Best Practices",
    "Compose",
    "Image Size",
  ];

  for (const cat of categories) {
    const count = categoryIssueCounts[cat];
    const issueLabel = count === 1 ? "1 issue" : `${count} issues`;
    console.log(`  ${cat} › ${chalk.dim(issueLabel)}`);
  }

  printFailing(failing);

  console.log(
    `\n  Run ${chalk.cyan("docker-doctor --verbose")} to list every error and warning`
  );

  printMigrationWarning(diagnostics);
};

// Node handles a signal only between two turns, and a slow terminal can take
// seconds for the findings of a large project.
const PRINTS_PER_TURN = 50;

const printInTurns = async (
  prints: readonly (() => void)[],
  start = 0
): Promise<void> => {
  const end = start + PRINTS_PER_TURN;

  for (const print of prints.slice(start, end)) {
    print();
  }

  if (end < prints.length) {
    await nextTurn();
    await printInTurns(prints, end);
  }
};

const printFinding = (
  d: Diagnostic,
  lines: string[] | undefined,
  isNew: boolean
): void => {
  let sevColor = chalk.cyan;
  let prefix = "ℹ INFO";

  if (d.severity === "error") {
    sevColor = chalk.red.bold;
    prefix = "✖ ERROR";
  } else if (d.severity === "warning") {
    sevColor = chalk.yellow;
    prefix = "⚠ WARN";
  }

  const lineInfo = isLineNumber(d.line) ? `:${d.line}` : "";
  const newMark = isNew ? ` ${chalk.bold("new")}` : "";
  console.log(
    `  ${sevColor(prefix)} [${chalk.dim(d.rule)}]${lineInfo}${newMark}`
  );

  printCodeFrame(lines, d.line, sevColor);

  console.log(`    ${chalk.white(sanitizeTerminalLine(d.message))}`);
  console.log(`    ${chalk.dim("Help:")} ${d.help}`);
  console.log();
};

const printDiagnosticsByFile = async (
  diagnostics: Diagnostic[],
  maskedFiles: MaskedFiles,
  fresh: ReadonlySet<Diagnostic>
): Promise<void> => {
  console.log(`\nFound ${chalk.bold(diagnostics.length)} issue(s):`);

  const filesGrouped = new Map<string, Diagnostic[]>();

  for (const d of diagnostics) {
    const group = filesGrouped.get(d.file);

    if (group === undefined) {
      filesGrouped.set(d.file, [d]);
    } else {
      group.push(d);
    }
  }

  await printInTurns(
    [...filesGrouped].flatMap(([file, fileDiags]) => {
      let lines: string[] | undefined;

      return [
        () => {
          console.log(`\n${chalk.underline.bold(sanitizeTerminalLine(file))}`);
          lines = maskedFiles.get(file)?.split("\n");
        },
        ...fileDiags.map((d) => () => {
          printFinding(d, lines, fresh.has(d));
        }),
      ];
    })
  );
};

const printDiagnostics = async (
  diagnostics: Diagnostic[],
  verbose: boolean,
  maskedFiles: MaskedFiles,
  categoryIssueCounts: Record<string, number>,
  failedFileCount: number,
  failing: readonly Diagnostic[],
  fresh: ReadonlySet<Diagnostic>
): Promise<void> => {
  if (diagnostics.length === 0) {
    // "Healthy" is a claim about every discovered file, so an incomplete
    // scan does not make it.
    console.log(
      failedFileCount === 0
        ? `\n${chalk.green.bold("✔ No issues found! Your Docker setup looks healthy.")}`
        : `\n${chalk.yellow.bold("⚠ No issues found in the files that could be analyzed.")}`
    );

    return;
  }

  if (!verbose) {
    printCategorySummary(diagnostics, categoryIssueCounts, failing);

    return;
  }

  await printDiagnosticsByFile(diagnostics, maskedFiles, fresh);
};

const printSuppressed = (
  suppressed: SuppressedDiagnostic[],
  verbose: boolean
): void => {
  if (suppressed.length === 0) {
    return;
  }

  const summary =
    suppressed.length === 1
      ? "1 finding suppressed by an ignore comment"
      : `${suppressed.length} findings suppressed by ignore comments`;

  console.log(`\n  ${chalk.bold(summary)}`);

  if (!verbose) {
    return;
  }

  for (const d of suppressed) {
    const file = sanitizeTerminalLine(d.file);
    const location = isLineNumber(d.line) ? `${file}:${d.line}` : file;

    const reason = hasText(d.reason)
      ? `  ${chalk.dim(sanitizeMessage(d.reason))}`
      : "";

    console.log(`    ${chalk.cyan(d.rule)}  ${location}${reason}`);
  }
};

// Only the new findings can fail a scan run with --baseline, so the
// summary says how many there are.
const printBaseline = (baseline: BaselineCounts | undefined): void => {
  if (baseline === undefined) {
    return;
  }

  console.log(
    `\n  ${chalk.bold("Baseline:")} ${baseline.new} new, ${baseline.existing} existing, ${baseline.resolved} resolved`
  );
};

const getWhaleMascot = (
  score: number,
  border: (text: string) => string
): string[] => {
  let eyes = "x x";
  let spout = "        ";

  if (score >= 75) {
    eyes = "◠ ◠";
    spout = chalk.cyan('  ":"   ');
  } else if (score >= 50) {
    eyes = "• •";
    spout = chalk.cyan("   .    ");
  }

  return [
    spout,
    border(" .---.  "),
    border(`( ${eyes} )>`),
    border(" \\___/  "),
  ];
};

// The widest line of the score box. The animation draws over the box, which
// takes more rows than it counts on when a line wraps.
const SCORE_BOX_COLUMNS = 62;

const easeOutCubic = (x: number): number => 1 - (1 - x) ** 3;

const printScoreBox = async (
  score: number,
  label: string,
  warningsCount: number,
  errorsCount: number,
  failedFileCount: number
): Promise<void> => {
  const { columns, isTTY } = process.stdout;

  const animationTurnedOff =
    hasText(process.env.CI) || hasText(process.env.NO_ANIMATION);

  const canAnimate =
    columns >= SCORE_BOX_COLUMNS &&
    process.env.TERM !== "dumb" &&
    process.env.NODE_ENV !== "test";

  const shouldAnimate = isTTY && !animationTurnedOff && canAnimate;

  let scoreColor = chalk.red.bold;

  if (score >= 90) {
    scoreColor = chalk.green.bold;
  } else if (score >= 75) {
    scoreColor = chalk.yellow.bold;
  } else if (score >= 50) {
    scoreColor = chalk.magenta.bold;
  }

  const border = scoreColor;
  const whaleLines = getWhaleMascot(score, border);

  // The utm tags let site analytics separate the person who ran the scan
  // from the visitors who follow their shared link — without them both land
  // on /share as untagged direct traffic.
  const shareQuery = new URLSearchParams({
    e: String(errorsCount),
    s: String(score),
    utm_medium: "terminal",
    utm_source: "cli",
    w: String(warningsCount),
  });

  const shareUrl = `https://docker-doctor.vercel.app/share?${shareQuery.toString()}`;

  if (shouldAnimate) {
    const frameCount = 20;
    const frameDelay = 15;

    process.stdout.write(HIDE_CURSOR);

    try {
      for (let frame = 0; frame <= frameCount; frame += 1) {
        const progress = easeOutCubic(frame / frameCount);
        const currentScore = Math.round(score * progress);
        const filledBlocks = Math.round(currentScore / 2);
        const emptyBlocks = 50 - filledBlocks;

        const bar =
          scoreColor("█".repeat(filledBlocks)) +
          chalk.dim("░".repeat(emptyBlocks));

        if (frame > 0) {
          process.stdout.write(`${cursorUp(whaleLines.length)}\r`);
        } else {
          console.log();
        }

        const scoreText = `${currentScore} / 100`;

        process.stdout.write(
          `  ${whaleLines[0]}  ${scoreColor(scoreText)} ${scoreColor(label)}\n` +
            `  ${whaleLines[1]}  ${bar}\n` +
            `  ${whaleLines[2]}  ${chalk.dim("Docker Doctor (https://docker-doctor.vercel.app)")}\n` +
            `  ${whaleLines[3]}\n`
        );

        if (frame < frameCount) {
          // eslint-disable-next-line no-await-in-loop -- each frame waits for the one before it
          await setTimeout(frameDelay);
        }
      }
    } finally {
      process.stdout.write(SHOW_CURSOR);
    }
  } else {
    const filledBlocks = Math.round(score / 2);
    const emptyBlocks = 50 - filledBlocks;

    const bar =
      scoreColor("█".repeat(filledBlocks)) + chalk.dim("░".repeat(emptyBlocks));

    const scoreText = `${score} / 100`;

    console.log(
      `\n  ${whaleLines[0]}  ${scoreColor(scoreText)} ${scoreColor(label)}`
    );
    console.log(`  ${whaleLines[1]}  ${bar}`);
    console.log(
      `  ${whaleLines[2]}  ${chalk.dim("Docker Doctor (https://docker-doctor.vercel.app)")}`
    );
    console.log(`  ${whaleLines[3]}`);
  }

  console.log(
    `\n  ${chalk.dim("────────────────────────────────────────────────────────────")}\n`
  );

  if (failedFileCount === 0) {
    console.log(`  Share: ${chalk.cyan(shareUrl)}`);
    console.log(`  Tell others how you did on socials\n`);
  } else {
    // The score covers only part of the project, so it is not one to share.
    const fileWord = failedFileCount === 1 ? "file" : "files";
    const warning = `⚠ Incomplete scan: ${failedFileCount} ${fileWord} could not be analyzed.`;

    console.log(`  ${chalk.yellow(warning)}`);
    console.log(`  The score covers only the analyzed files.\n`);
  }

  console.log(`  Docs: ${chalk.cyan("https://docker-doctor.vercel.app")}`);
  console.log(`  Learn more about fixing issues, setting up CI/CD, and`);
  console.log(`  configuring rules with a config file\n`);
  console.log(
    `  GitHub: ${chalk.cyan("https://github.com/PunGrumpy/docker-doctor")}`
  );
  console.log(`  Report issues and star the repository!`);
};

export const formatTerminal = async (
  diagnostics: Diagnostic[],
  score: number,
  label: string,
  project: ProjectInfo,
  verbose = false,
  maskedFiles: MaskedFiles = new Map(),
  failedFileCount = 0,
  suppressed: SuppressedDiagnostic[] = [],
  baseline: TerminalBaseline | null = null,
  failing: readonly Diagnostic[] = []
): Promise<void> => {
  if (verbose) {
    console.log(`\n${chalk.bold("Docker Doctor Diagnostics")}`);
    console.log(`=================================`);
    printDiscoveredFiles(project);
  }

  const categoryIssueCounts = {
    "Best Practices": 0,
    Compose: 0,
    "Image Size": 0,
    Performance: 0,
    Security: 0,
  } satisfies Record<RuleCategory, number>;

  let warningsCount = 0;
  let errorsCount = 0;

  for (const d of diagnostics) {
    const category =
      d.category ?? findRule(d.rule)?.category ?? "Best Practices";

    categoryIssueCounts[category] = (categoryIssueCounts[category] || 0) + 1;

    if (d.severity === "warning") {
      warningsCount += 1;
    } else if (d.severity === "error") {
      errorsCount += 1;
    }
  }

  await printDiagnostics(
    diagnostics,
    verbose,
    maskedFiles,
    categoryIssueCounts,
    failedFileCount,
    failing,
    baseline?.fresh ?? new Set()
  );

  printSuppressed(suppressed, verbose);
  printBaseline(baseline?.counts);

  await printScoreBox(
    score,
    label,
    warningsCount,
    errorsCount,
    failedFileCount
  );
};
