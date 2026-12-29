import { existsSync } from "node:fs";
import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { format } from "node:util";

import type {
  Diagnostic,
  DiagnosticSeverity,
  DockerDoctorConfig,
  ProjectInfo,
  ScoreResult,
} from "@docker-doctor/core";
import {
  allRules,
  calculateScore,
  closestMatch,
  compareWithBaseline,
  findRuleByName,
  isNewFinding,
  loadConfig,
  toJsonReport,
} from "@docker-doctor/core";
import type { SkillAgentType } from "agent-install";
import chalk from "chalk";
import { Command, InvalidArgumentError, Option } from "commander";

import packageJson from "../package.json" with { type: "json" };
import { sanitizeTerminalLine, sanitizeTerminalText } from "./agents/sanitize";
import { readBaseline } from "./baseline";
import type { SavedBaseline } from "./baseline";
import { isInForeground } from "./foreground";
import { formatTerminal } from "./formatters/terminal";
import { runPostScanSteps } from "./post-scan";
import { PromptClosedError } from "./prompt-closed-error";
import { askMultiSelect } from "./prompts";
import { QuestionTerminal } from "./question-terminal";
import type { ScanFailure, ScanResult } from "./scan-project";
import { scanInThread } from "./scan-thread";
import {
  CLEAR_TO_LINE_END,
  HIDE_CURSOR,
  SHOW_CURSOR,
} from "./terminal-control";
import { hasText } from "./text";
import { describeScanCommand, describeUnknownCommand } from "./unknown-command";

// chalk reads FORCE_COLOR but not NO_COLOR. Per https://no-color.org any
// non-empty NO_COLOR turns color off, and here it wins over FORCE_COLOR.
if (hasText(process.env.NO_COLOR)) {
  chalk.level = 0;
}

// Exit 2 ("scan incomplete") outranks exit 1 ("findings"): a file we could not
// analyze, or a report we could not write, must never read as a clean pass.
const SCAN_FAILURE_EXIT_CODE = 2;

// console.log drops write errors unless stdout has a listener. EPIPE only
// means the reader, such as `head`, has seen enough.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") {
    return;
  }

  console.error(
    `Error: could not write the output: ${sanitizeTerminalLine(error.message)}`
  );
  process.exit(SCAN_FAILURE_EXIT_CODE);
});

// Once stdout is in use, console.log of Bun 1.3 drops what a full pipe does not
// take, so a slow reader such as `less` missed findings without a word.
if (process.versions.bun !== undefined) {
  console.log = (...values: unknown[]): void => {
    process.stdout.write(`${format(...values)}\n`);
  };
}

// agent-install is only needed by `install` and the handoff, so a scan loads
// it on demand rather than at startup.
const loadSkillInstall = async () => await import("./agents/skill-install");

// While the spinner runs it owns the current line, so a warning written to
// stderr would land after the frame text. Clear the line first.
let spinnerOwnsLine = false;

// Only a parser error keeps its line breaks, for the lines it quotes. The bar
// tells those from the lines docker-doctor writes.
const formatProblem = (message: string): string =>
  sanitizeTerminalText(message.trimEnd()).replaceAll("\n", "\n  | ");

const printWarning = (message: string): void => {
  if (spinnerOwnsLine) {
    process.stdout.write(`\r${CLEAR_TO_LINE_END}`);
  }

  // Every warning can quote the scanned repository: a file name, a config
  // key, a parser error. None of it may reach the terminal as a control
  // sequence.
  console.error(formatProblem(message));
};

// A post-scan step that could not write its files is a failure of its own, but
// never enough to outrank an incomplete scan.
const POST_SCAN_FAILURE_EXIT_CODE = 1;

// Parser errors are multi-line (they quote the offending source). Flatten them
// so the summary stays a readable one-line-per-file list; the unflattened
// message was already printed in full when the failure was caught.
const WHITESPACE_RUN = /\s+/gu;

const flattenMessage = (message: string): string =>
  message.replaceAll(WHITESPACE_RUN, " ").trim();

const FAIL_ON_VALUES = ["error", "warning", "info", "none"] as const;

type FailOn = (typeof FAIL_ON_VALUES)[number];

const FAILING_SEVERITIES: Record<FailOn, ReadonlySet<DiagnosticSeverity>> = {
  error: new Set(["error"]),
  info: new Set(["error", "warning", "info"]),
  none: new Set(),
  warning: new Set(["error", "warning"]),
};

const scanExitCode = (scanIncomplete: boolean, failing: boolean): number => {
  if (scanIncomplete) {
    return SCAN_FAILURE_EXIT_CODE;
  }

  return failing ? 1 : 0;
};

const reportScanFailures = (
  failures: ScanFailure[],
  hasScore: boolean
): void => {
  if (failures.length === 0) {
    return;
  }

  const fileWord = failures.length === 1 ? "file" : "files";

  const scoreNote = hasScore
    ? "; the score below covers only the files that were analyzed."
    : ".";

  console.error(
    `Docker Doctor could not analyze ${failures.length} ${fileWord}${scoreNote}`
  );

  for (const failure of failures) {
    console.error(
      `  - ${sanitizeTerminalLine(failure.file)}: ${flattenMessage(sanitizeTerminalLine(failure.message))}`
    );
  }
};

const noFilesFoundMessage = (rootDir: string): string =>
  `No Dockerfiles or Compose files found in ${sanitizeTerminalLine(rootDir)}`;

const noScoreMessage = (scannedFileCount: number): string => {
  const fileWord = scannedFileCount === 1 ? "file" : "files";

  return `Docker Doctor checked none of the ${scannedFileCount} discovered ${fileWord}, so there is no score`;
};

// Every discovered file failed or had nothing to check. A score here would
// describe no file at all.
const printNothingAnalyzed = (
  scannedFileCount: number,
  failureCount: number
): void => {
  console.log(`\n${chalk.yellow("⚠")} ${noScoreMessage(scannedFileCount)}.`);
  console.log(
    `  A Dockerfile needs at least one instruction. A Compose file needs something the rules check, such as a service.`
  );

  if (failureCount > 0) {
    console.log(
      `  The files that could not be read or parsed are listed above.`
    );
  }
};

// A scan with no files has no score. The terminal says why instead of
// printing an empty report.
const printNothingScanned = (rootDir: string): void => {
  console.log(`\n${chalk.yellow("⚠")} ${noFilesFoundMessage(rootDir)}.`);
  console.log(
    `  docker-doctor scans files named Dockerfile, Dockerfile.*, *.dockerfile,`
  );
  console.log(
    `  compose.yaml, docker-compose.yaml and variants such as compose.prod.yaml`
  );
  console.log(
    `  (.yaml or .yml). Check the directory and your ignore.files patterns.`
  );
};

// .dockerignore files are discovered for use-dockerignore, not scanned.
const countScannedFiles = ({
  composeFiles,
  dockerfiles,
}: ProjectInfo): number => dockerfiles.length + composeFiles.length;

interface ScanOutcome extends ScanResult {
  ignoredConfig: boolean;
  rootDir: string;
  scannedFileCount: number;
}

interface OutputOptions {
  // Only findings whose fingerprint is missing from the saved report can
  // fail the scan.
  baseline: SavedBaseline | null;
  failOn: FailOn;
  json?: boolean;
  score?: boolean;
  // Null when there is nobody to ask.
  terminal: QuestionTerminal | null;
  verbose?: boolean;
}

// CI=0 and CI=false are how a person turns the variable off.
const CI_OFF_VALUES = new Set(["", "0", "false"]);

// A dumb terminal cannot move the cursor, which the spinner and every question
// do.
const isDumbTerminal = (): boolean => process.env.TERM === "dumb";

// A CI runner can allocate a terminal, but nobody is there to answer.
const isCI = (): boolean => !CI_OFF_VALUES.has(process.env.CI ?? "");

const isInteractive = (): boolean =>
  process.stdout.isTTY && process.stdin.isTTY && !isDumbTerminal();

const canAskQuestions = (): boolean =>
  isInteractive() && !isCI() && isInForeground();

const writeTerminalReport = async (
  scan: ScanOutcome,
  { label, score }: { label: string; score: number },
  { baseline, terminal, verbose }: OutputOptions,
  exitCode: number,
  failing: readonly Diagnostic[]
): Promise<number> => {
  const {
    diagnostics,
    failures,
    maskedFiles,
    ignoredConfig,
    project,
    rootDir,
  } = scan;

  await formatTerminal(
    diagnostics,
    score,
    label,
    project,
    verbose === true,
    maskedFiles,
    failures.length,
    scan.suppressed,
    baseline === null
      ? null
      : {
          counts: compareWithBaseline(diagnostics, baseline.fingerprints),
          fresh: new Set(
            diagnostics.filter((d) => isNewFinding(d, baseline.fingerprints))
          ),
        },
    failing
  );

  let wizardOk = true;

  if (terminal !== null) {
    wizardOk = await runPostScanSteps(
      {
        diagnostics,
        ignoredConfig,
        report: toJsonReport({
          analyzedFiles: scan.analyzedFileCount,
          baseline: baseline?.fingerprints ?? null,
          diagnostics,
          failures,
          label,
          project,
          score,
          suppressed: scan.suppressed,
        }),
        rootDir,
      },
      terminal
    );
  }

  return wizardOk ? exitCode : Math.max(POST_SCAN_FAILURE_EXIT_CODE, exitCode);
};

// --score prints the bare number, and nothing at all when there is no
// score, so a script can tell "no score" from any number. --json prints
// the full report.
const writeMachineReport = async (
  scan: ScanOutcome,
  { label, score }: ScoreResult,
  { baseline, score: scoreOnly }: OutputOptions
): Promise<void> => {
  if (scoreOnly === true) {
    if (score !== null) {
      console.log(score);
    }

    return;
  }

  // Each step takes a while for a large report, and Node handles a signal only
  // between two turns. The scan ends in the middle of one, so this goes on to
  // the next.
  await nextTurn();

  const report = toJsonReport({
    analyzedFiles: scan.analyzedFileCount,
    baseline: baseline?.fingerprints ?? null,
    diagnostics: scan.diagnostics,
    failures: scan.failures,
    label,
    project: scan.project,
    score,
    suppressed: scan.suppressed,
  });

  await nextTurn();
  const text = JSON.stringify(report, null, 2);
  await nextTurn();
  process.stdout.write(text);
  // Node reports no error when only the start of a write fits on the disk.
  // The next write does fail, so the newline goes out on its own.
  process.stdout.write("\n");
};

// Findings match by their path from the scan root, so a report saved from
// another directory shares no path with this scan. A report whose files are
// scanned here is from the right directory, however many of its findings
// were fixed since.
const warnIfBaselineIsFromAnotherDirectory = (
  baseline: SavedBaseline,
  { dockerfiles, composeFiles }: ProjectInfo
): void => {
  const scanned = [...dockerfiles, ...composeFiles];

  if (baseline.files.size === 0 || scanned.some((f) => baseline.files.has(f))) {
    return;
  }

  printWarning(
    "Warning: no finding matches the --baseline report. Save the report and run the scan from the same directory, because findings match by their path from it."
  );
};

const writeScanOutput = async (
  scan: ScanOutcome,
  options: OutputOptions
): Promise<number> => {
  const { analyzedFileCount, diagnostics, failures, rootDir } = scan;
  const scoreResult = calculateScore(diagnostics, analyzedFileCount);

  reportScanFailures(failures, scoreResult.score !== null);

  // Every output mode gates on the same condition, so the same
  // project cannot pass in one mode and fail in another.
  const failingSeverities = FAILING_SEVERITIES[options.failOn];

  const failing = diagnostics.filter(
    (d) =>
      failingSeverities.has(d.severity) &&
      (options.baseline === null ||
        isNewFinding(d, options.baseline.fingerprints))
  );

  const exitCode = scanExitCode(failures.length > 0, failing.length > 0);

  if (options.baseline !== null) {
    warnIfBaselineIsFromAnotherDirectory(options.baseline, scan.project);
  }

  if (options.score === true || options.json === true) {
    if (scoreResult.score === null) {
      const message =
        scan.scannedFileCount === 0
          ? noFilesFoundMessage(rootDir)
          : noScoreMessage(scan.scannedFileCount);

      console.error(`Warning: ${message}`);
    }

    await writeMachineReport(scan, scoreResult, options);

    return exitCode;
  }

  if (scoreResult.score === null) {
    if (scan.scannedFileCount === 0) {
      printNothingScanned(rootDir);
    } else {
      printNothingAnalyzed(scan.scannedFileCount, failures.length);
    }

    return exitCode;
  }

  return await writeTerminalReport(
    scan,
    scoreResult,
    options,
    exitCode,
    failing
  );
};

const statOrNull = async (filePath: string): Promise<Stats | null> => {
  try {
    return await fs.stat(filePath);
  } catch {
    return null;
  }
};

const pathExists = async (filePath: string): Promise<boolean> => {
  try {
    await fs.access(filePath);

    return true;
  } catch {
    return false;
  }
};

// Ends the run when the directory was deleted, so it is asked for only where a
// relative path or the project itself is needed.
const currentDirectory = (): string => {
  try {
    return process.cwd();
  } catch {
    console.error(
      "Error: the current directory no longer exists. Change to another one and run docker-doctor again."
    );

    return process.exit(1);
  }
};

const resolveFromHere = (target: string): string =>
  path.isAbsolute(target)
    ? path.resolve(target)
    : path.resolve(currentDirectory(), target);

// Flag paths resolve from where the command was run, like every other CLI.
// Earlier releases resolved --config from the scanned directory. That still
// works when the cwd-relative path does not exist, with a warning.
const resolveConfigPath = async (
  configOption: string | undefined,
  rootDir: string
): Promise<string | undefined> => {
  if (!hasText(configOption)) {
    return undefined;
  }

  const fromCwd = resolveFromHere(configOption);

  if (await pathExists(fromCwd)) {
    return fromCwd;
  }

  const fromRoot = path.resolve(rootDir, configOption);

  if (fromRoot !== fromCwd && (await pathExists(fromRoot))) {
    console.error(
      `Warning: --config ${sanitizeTerminalLine(configOption)} was found relative to the scanned directory, not the current directory. Pass a path relative to the current directory or an absolute path.`
    );

    return fromRoot;
  }

  // Found nowhere: loadConfig reports "Specified config file not found at"
  // with the cwd-relative path, which is where the user should look.
  return fromCwd;
};

// Project discovery would otherwise fail with a raw ENOENT or ENOTDIR from
// scandir.
const findScanTargetProblem = async (
  rootDir: string,
  unknownCommand: string | null
): Promise<string | null> => {
  const rootStat = await statOrNull(rootDir);

  if (rootStat === null) {
    return unknownCommand ?? `Directory not found: ${rootDir}`;
  }

  if (!rootStat.isDirectory()) {
    return `${rootDir} is not a directory. Pass the directory that contains your Dockerfile or Compose file.`;
  }

  return null;
};

// Set once a run may ask something.
let questionTerminal: QuestionTerminal | null = null;

// A run that ends before it has something to ask never calls this, and leaves
// what is typed to the next command.
const takeTerminal = (hasQuestions: boolean): QuestionTerminal | null => {
  questionTerminal =
    hasQuestions && canAskQuestions() ? new QuestionTerminal() : null;

  return questionTerminal;
};

const giveTerminalBack = async (): Promise<void> => {
  await questionTerminal?.close();
};

interface RunningInstall {
  // Set by a signal. Ends the process.
  end: (() => void) | null;
  readonly stop: AbortController;
}

// Set while agents get the skill. A signal then waits until the run has said
// which of them have it.
let runningInstall: RunningInstall | null = null;

const endWith = (end: () => void): void => {
  if (runningInstall !== null) {
    runningInstall.end ??= end;
    runningInstall.stop.abort();
  } else if (questionTerminal === null) {
    end();
  } else {
    void questionTerminal.leave(end);
  }
};

// Nothing else handles SIGQUIT, so whoever waits for this run sees the signal.
const endByQuit = (): void => {
  if (process.stdout.isTTY && !isDumbTerminal()) {
    process.stdout.write(SHOW_CURSOR);
  }

  process.removeAllListeners("SIGQUIT");
  process.kill(process.pid, "SIGQUIT");
  // The first process of a container is not ended by it.
  process.exit(131);
};

// A signal that ends the process by itself runs no exit handler, and those
// give the terminal its cursor back.
const exitOnSignals = (): void => {
  for (const [signal, exitCode] of [
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    process.on(signal, () => {
      endWith(() => process.exit(exitCode));
    });
  }

  process.on("SIGQUIT", () => {
    endWith(endByQuit);
  });
};

const program = new Command();

program
  .name("docker-doctor")
  .description("Static analysis for Dockerfile and Docker Compose files")
  .version(packageJson.version, "-V, --version", "display the version number")
  // Without this, a scan flag after a subcommand is accepted and ignored, as
  // in `rules list --json`.
  .enablePositionalOptions()
  .configureOutput({
    outputError: (message, write) => {
      write(`${sanitizeTerminalLine(message.trimEnd())}\n`);
    },
  })
  .showHelpAfterError("(add --help for additional information)");

// A script passes an empty value when its variable is not set. Taking that as
// "no value" would scan another directory, or drop the config, without a word.
const rejectEmpty = (value: string): string => {
  if (value === "") {
    throw new InvalidArgumentError("The value is empty.");
  }

  return value;
};

interface ScanOptions {
  baseline?: string;
  config?: string | false;
  failOn: FailOn;
  json: boolean;
  score: boolean;
  verbose: boolean;
}

// --config and --no-config share one option value and the last flag wins, so
// the conflict has to be seen as the flags are parsed.
const configFlags = new Set<string>();

program.on("option:config", () => {
  configFlags.add("--config");
});

program.on("option:no-config", () => {
  configFlags.add("--no-config");
});

program
  .argument("[dir]", "directory to scan", rejectEmpty, ".")
  .option("-v, --verbose", "show verbose diagnostics description", false)
  .option("-s, --score", "only output numeric health score", false)
  .option("-j, --json", "output results as JSON report", false)
  .option("-c, --config <path>", "custom config file path", rejectEmpty)
  .addOption(
    new Option(
      "--fail-on <severity>",
      "lowest diagnostic severity that makes the scan exit 1; none never fails on findings"
    )
      .choices(FAIL_ON_VALUES)
      .default("error")
  )
  .option(
    "--baseline <report.json>",
    "a saved --json report; only findings it does not have can fail the scan",
    rejectEmpty
  )
  .option(
    "--no-config",
    "ignore config files and inline ignore comments and use the defaults, for repositories you did not write"
  )
  .action(async (dir: string, options: ScanOptions) => {
    const isSilent = options.score || options.json;

    // The spinner and progress lines only make sense on an interactive
    // terminal in the default output mode.
    const showProgress = process.stdout.isTTY && !isSilent && !isDumbTerminal();

    const restoreCursor = (): void => {
      if (showProgress) {
        process.stdout.write(SHOW_CURSOR);
      }
    };

    process.on("exit", restoreCursor);
    exitOnSignals();

    const rootDir = resolveFromHere(dir);

    try {
      if (configFlags.size > 1) {
        console.error(
          "Error: --config and --no-config cannot be used together."
        );
        process.exitCode = 1;

        return;
      }

      // Checked before the spinner starts, so the error path never hides
      // the cursor.
      const scanTargetProblem = await findScanTargetProblem(
        rootDir,
        describeUnknownCommand(
          dir,
          program.commands.map((command) => command.name())
        )
      );

      if (scanTargetProblem !== null) {
        console.error(`Error: ${sanitizeTerminalLine(scanTargetProblem)}`);
        process.exitCode = 1;

        return;
      }

      // Read before the scan, so a missing or stale report fails at once.
      const baseline =
        options.baseline === undefined
          ? null
          : await readBaseline(options.baseline);

      const startTime = Date.now();

      let statusText = "Discovering workspace...";
      const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
      let frameIndex = 0;
      let spinnerInterval: NodeJS.Timeout | null = null;

      const setStatus = (text: string) => {
        statusText = text;
      };

      if (showProgress) {
        spinnerOwnsLine = true;
        process.stdout.write(HIDE_CURSOR);
        process.stdout.write(`${chalk.cyan(spinnerFrames[0])} ${statusText}`);
        spinnerInterval = setInterval(() => {
          process.stdout.write(
            `\r${CLEAR_TO_LINE_END}${chalk.cyan(spinnerFrames[frameIndex])} ${statusText}`
          );
          frameIndex = (frameIndex + 1) % spinnerFrames.length;
        }, 80);
      }

      try {
        // A config file can be code, so --no-config never reads one.
        let config: DockerDoctorConfig = {};

        if (options.config !== false) {
          setStatus("Loading configuration...");
          // Warnings go to stderr so the --json and --score stdout contracts
          // stay machine-readable.
          const configPath = await resolveConfigPath(options.config, rootDir);

          // A key the repository wrote can hold a line break, and what comes
          // after it would read as a message of its own.
          config = await loadConfig(rootDir, configPath, (message) => {
            printWarning(`Warning: ${sanitizeTerminalLine(message)}`);
          });
        }

        setStatus("Scanning workspace files...");

        const scan = await scanInThread(
          {
            categories: config.categories,
            ignoreFiles: config.ignore?.files,
            quotesFiles: options.verbose && !isSilent,
            // An ignore comment is as author-controlled as a config file, so
            // --no-config turns both off.
            readIgnores: options.config !== false,
            rootDir,
            rules: config.rules,
          },
          {
            onProject: (project) => {
              takeTerminal(!isSilent && countScannedFiles(project) > 0);
            },
            onStatus: setStatus,
            onWarning: printWarning,
          }
        );

        const scannedFileCount = countScannedFiles(scan.project);
        const duration = ((Date.now() - startTime) / 1000).toFixed(1);

        if (spinnerInterval !== null) {
          clearInterval(spinnerInterval);
          spinnerInterval = null;
          spinnerOwnsLine = false;
          process.stdout.write(`\r${CLEAR_TO_LINE_END}${SHOW_CURSOR}`);
        }

        if (showProgress) {
          const fileWord = scannedFileCount === 1 ? "file" : "files";

          console.log(
            `${chalk.green("✔")} Scanned ${scannedFileCount} ${fileWord} in ${duration}s`
          );
        }

        process.exitCode = await writeScanOutput(
          {
            ...scan,
            ignoredConfig: options.config === false,
            rootDir,
            scannedFileCount,
          },
          { ...options, baseline, terminal: questionTerminal }
        );
      } finally {
        if (spinnerInterval !== null) {
          clearInterval(spinnerInterval);
          spinnerOwnsLine = false;
          process.stdout.write(`\r${CLEAR_TO_LINE_END}${SHOW_CURSOR}`);
        }
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);

      // A line break in a name is not one the parser wrote.
      const names = [
        rootDir,
        options.baseline,
        options.config === false ? null : options.config,
      ].filter(hasText);

      let problem = msg;

      for (const name of names) {
        // A function, because `$&` in a replacement text is a pattern.
        problem = problem.replaceAll(name, () => sanitizeTerminalLine(name));
      }

      // A config parse error quotes the config file, which the scanned
      // repository supplies.
      console.error(`Error: ${formatProblem(problem)}`);
      // Set the code rather than exiting: a pending stdout write (a piped
      // --json report) must still be allowed to flush.
      process.exitCode = 1;
    } finally {
      await giveTerminalBack();
    }
  });

// Curated picker entries shown alongside whatever agents are detected on this
// machine — any other agent-install id still works via --agent.
const CURATED_INSTALL_AGENTS: SkillAgentType[] = [
  "claude-code",
  "codex",
  "cursor",
  "opencode",
];

const resolveInstallAgents = async (
  requested: string[] | undefined
): Promise<SkillAgentType[] | null> => {
  const {
    agentDisplayName,
    detectInstalledSkillAgents,
    getSkillAgentTypes,
    isSkillAgentType,
  } = await loadSkillInstall();

  if (requested && requested.length > 0) {
    const invalid = requested.filter((agent) => !isSkillAgentType(agent));

    if (invalid.length > 0) {
      const suggestion = closestMatch(invalid[0], getSkillAgentTypes());

      const hint =
        suggestion === undefined ? "" : `. Did you mean ${suggestion}?`;

      console.error(
        `Unknown agent id(s): ${sanitizeTerminalLine(invalid.join(", "))}${hint}`
      );
      console.error(
        `Valid ids: ${getSkillAgentTypes()
          .filter((agent) => agent !== "universal")
          .join(", ")}`
      );

      return null;
    }

    return requested.filter((agent) => isSkillAgentType(agent));
  }

  const terminal = takeTerminal(true);

  if (terminal === null) {
    console.error(
      "Non-interactive run: pass --agent <id...> (e.g. --agent claude-code cursor)."
    );

    return null;
  }

  const installedAgents = await detectInstalledSkillAgents();
  const detected = installedAgents.filter((agent) => agent !== "universal");
  const choices = [...new Set([...detected, ...CURATED_INSTALL_AGENTS])];
  const detectedSet = new Set<SkillAgentType>(detected);

  try {
    const picked = await askMultiSelect(
      "Which coding agents should get the docker-doctor skill?",
      choices.map((agent) => ({
        label: agentDisplayName(agent),
        selected: detectedSet.has(agent),
      })),
      terminal
    );

    return picked.map((i) => choices[i]);
  } catch (error: unknown) {
    if (error instanceof PromptClosedError) {
      if (error.notice !== null) {
        console.error(error.notice);
      }

      console.error(
        "No answer, so nothing was installed. To install without a question, pass --agent <id...>."
      );

      return null;
    }

    throw error;
  }
};

program
  .command("install")
  .description("install the Docker Doctor agent skill for your coding agents")
  .option(
    "-a, --agent <agents...>",
    "agent id(s) to install for (e.g. claude-code codex cursor)",
    (value, previous: string[] | undefined) => [
      ...(previous ?? []),
      rejectEmpty(value),
    ]
  )
  .option(
    "-g, --global",
    "install into each agent's global skills directory (e.g. ~/.claude/skills) instead of the current project"
  )
  .action(async (options: { agent?: string[]; global?: boolean }) => {
    exitOnSignals();

    const skills = await loadSkillInstall();
    const source = skills.getSkillSourceDirectory();

    if (source === null) {
      console.error(
        "Bundled skill not found — this looks like a broken installation."
      );
      process.exitCode = 1;

      return;
    }

    const agents = await resolveInstallAgents(options.agent);
    await giveTerminalBack();

    if (agents === null) {
      process.exitCode = 1;

      return;
    }

    if (agents.length === 0) {
      console.log("Nothing selected — skipped.");

      return;
    }

    // A global install writes nothing in the project.
    const projectRoot =
      options.global === true ? homedir() : currentDirectory();

    const running: RunningInstall = { end: null, stop: new AbortController() };
    runningInstall = running;

    const result = await skills.installSkillForAgents(agents, {
      global: options.global,
      projectRoot,
      signal: running.stop.signal,
    });

    runningInstall = null;

    if (!result) {
      console.error("Failed to install the skill.");
      process.exitCode = 1;

      return;
    }

    for (const installed of result.installed) {
      console.log(
        `  ${chalk.green("✔")} ${skills.agentDisplayName(installed.agent)} → ${sanitizeTerminalLine(installed.path)}`
      );
    }

    for (const failed of result.failed) {
      console.error(
        `  ${chalk.red("✖")} ${skills.agentDisplayName(failed.agent)}: ${sanitizeTerminalLine(failed.error)}`
      );
    }

    for (const { agent, isPartial } of result.stopped) {
      const state = isPartial
        ? "stopped while its skill was being written, so it can be incomplete. Run the install again"
        : "not installed, because the command was stopped first";

      console.error(
        `  ${chalk.yellow("⚠")} ${skills.agentDisplayName(agent)}: ${state}`
      );
    }

    if (result.installed.length > 0) {
      const scope = options.global === true ? "any project" : "this project";
      console.log(
        `\n  The agent can now run ${chalk.cyan("/docker-doctor")} to scan and triage ${scope}.`
      );
    }

    process.exitCode = result.failed.length > 0 ? 1 : 0;
    running.end?.();
  });

const rules = program
  .command("rules")
  .description("manage and list configuration rules");

rules
  .command("list")
  .description("list all available rules")
  .action(() => {
    console.log("\nAvailable Rules:");
    console.log("================\n");

    for (const rule of allRules) {
      console.log(`- ${rule.key} (${rule.category})`);
      console.log(`  Default Severity: ${rule.defaultSeverity}`);
      console.log(`  Description:      ${rule.message}\n`);
    }
  });

rules
  .command("explain")
  .argument("<rule>", "", rejectEmpty)
  .description("explain a specific rule in detail")
  .action((ruleKey: string) => {
    const rule = findRuleByName(ruleKey);

    if (!rule) {
      const suggestion = closestMatch(
        ruleKey,
        allRules.flatMap(({ key }) => [key, key.slice(key.indexOf("/") + 1)])
      );

      const hint =
        suggestion === undefined ? "" : ` Did you mean ${suggestion}?`;

      console.error(
        `Rule '${sanitizeTerminalLine(ruleKey)}' not found.${hint} Run docker-doctor rules list to see every rule.`
      );
      process.exitCode = 1;

      return;
    }

    console.log(`\nRule:             ${rule.key}`);
    console.log(`Category:         ${rule.category}`);
    console.log(`Default Severity: ${rule.defaultSeverity}`);
    console.log(`Description:      ${rule.message}`);
    console.log(`Help / Fix:       ${rule.help}\n`);
  });

const cliArguments = process.argv.slice(2);

const scanCommandHint = describeScanCommand(
  cliArguments,
  new Set(
    program.options.flatMap((option) =>
      option.required
        ? [option.short, option.long].filter((flag) => flag !== undefined)
        : []
    )
  )
);

if (scanCommandHint !== null && !existsSync(cliArguments[0])) {
  console.error(`Error: ${sanitizeTerminalLine(scanCommandHint)}`);
  process.exitCode = 1;
} else {
  program.parse(process.argv);
}
