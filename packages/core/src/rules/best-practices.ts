import { parseCopyArgs } from "../parsers/add-args";
import { parseExecForm } from "../parsers/exec-form";
import {
  collectGlobalArgDefaults,
  isScratch,
  parseFromArgs,
  resolveFromVariables,
} from "../parsers/image-ref";
import { stripRunFlags } from "../parsers/run-flags";
import { maskQuotedText } from "../parsers/shell-quotes";
import { splitShellCommands, splitShellWords } from "../parsers/shell-words";
import { hasText } from "../text";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
  RuleCategory,
} from "../types/index";
import { createDiagnostic } from "./create-diagnostic";
import {
  hasAptGetInstall,
  hasAptGetUpdate,
  hasAptInstall,
  hasAptUpdate,
} from "./package-managers";

const BEST_PRACTICES = "Best Practices" satisfies RuleCategory;

export const requireHealthcheck: DockerfileRule = {
  anchor: "file",
  category: BEST_PRACTICES,
  check(instructions, file) {
    const hasHealthcheck = instructions.some(
      (inst) => inst.instruction === "HEALTHCHECK"
    );

    const hasExposedPortsOrEntry = instructions.some(
      (inst) =>
        inst.instruction === "EXPOSE" ||
        inst.instruction === "CMD" ||
        inst.instruction === "ENTRYPOINT"
    );

    if (!hasHealthcheck && hasExposedPortsOrEntry) {
      return [
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          "No HEALTHCHECK instruction found. Containers running services should expose healthchecks to enable auto-healing.",
          this.help,
          1
        ),
      ];
    }

    return [];
  },
  defaultSeverity: "info",
  help: "Use HEALTHCHECK (e.g., `HEALTHCHECK --interval=30s --timeout=3s CMD curl -f http://localhost/ || exit 1`) so Docker can monitor the container's live status.",
  key: "docker-doctor/require-healthcheck",
  message: "Add a HEALTHCHECK instruction",
};

// ADD auto-extracts local tar archives (identity, gzip, bzip2, xz, zstd).
// Zip files are copied verbatim, so COPY is the right instruction for them.
const AUTO_EXTRACT_SUFFIXES = [
  ".tar",
  ".tar.gz",
  ".tgz",
  ".tar.bz2",
  ".tbz2",
  ".tbz",
  ".tar.xz",
  ".txz",
  ".tar.zst",
  ".tzst",
] as const;

const REMOTE_ADD_SOURCE = /^(?:(?:https?|ssh|git):\/\/|[\w-]+@[\w.-]+:)/iu;

const TRAILING_VARIABLE = /\$\w+$/u;

// The variable may hold an archive suffix.
const endsInVariable = (src: string): boolean =>
  TRAILING_VARIABLE.test(src) || (src.endsWith("}") && src.includes("${"));

const isPlainCopy = (inst: DockerfileInstruction): boolean => {
  const { flags, operands } = parseCopyArgs(inst.heredocHeader ?? inst.args);
  const sources = operands.slice(0, -1);

  const unpack = !flags.some(
    (flag) =>
      flag.startsWith("--unpack=") &&
      flag.slice("--unpack=".length).toLowerCase() === "false"
  );

  return (
    sources.length > 0 &&
    sources.every((src) => {
      // A variable at the start may hold a URL, which COPY rejects.
      if (!hasText(src) || src.startsWith("$") || REMOTE_ADD_SOURCE.test(src)) {
        return false;
      }

      const lower = src.toLowerCase();

      return (
        !unpack ||
        (!endsInVariable(src) &&
          !AUTO_EXTRACT_SUFFIXES.some((suffix) => lower.endsWith(suffix)))
      );
    })
  );
};

export const preferCopyOverAdd: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of instructions) {
      if (inst.instruction === "ADD" && isPlainCopy(inst)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `ADD instruction used for regular files: '${inst.args}'. COPY is simpler and less prone to magic side effects.`,
            this.help,
            inst.line
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Use COPY for ordinary files. Keep ADD when you need to extract a local tar archive, fetch a URL, or clone a Git repository.",
  key: "docker-doctor/prefer-copy-over-add",
  message: "Prefer COPY over ADD",
};

export const requireLabels: DockerfileRule = {
  anchor: "file",
  category: BEST_PRACTICES,
  check(instructions, file) {
    const argDefaults = collectGlobalArgDefaults(instructions);
    const namedStages = new Map<string, { hasLabel: boolean }>();
    let current = { hasLabel: false };
    let fromLine = 1;

    for (const inst of instructions) {
      if (inst.instruction === "LABEL") {
        current.hasLabel = true;
      } else if (inst.instruction === "FROM") {
        const { base, stage } = parseFromArgs(inst.args);
        const resolved = resolveFromVariables(base ?? "", argDefaults);
        const parent = namedStages.get(resolved.toLowerCase());
        current = { hasLabel: parent?.hasLabel ?? false };
        fromLine = inst.line;
        const name = stage?.toLowerCase();

        if (hasText(name) && !namedStages.has(name)) {
          namedStages.set(name, current);
        }
      }
    }

    if (!current.hasLabel) {
      return [
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          "No LABEL metadata was found for the final image. Adding labels helps identify build information, maintainers, and descriptions.",
          this.help,
          fromLine
        ),
      ];
    }

    return [];
  },
  defaultSeverity: "info",
  help: 'Use LABEL instructions (e.g. `LABEL org.opencontainers.image.authors="..."`) to document ownership, license, version, and build info.',
  key: "docker-doctor/require-labels",
  message: "Add LABEL metadata to images",
};

export const combineAptUpdateInstall: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of instructions) {
      if (inst.instruction === "RUN") {
        // The rule is about apt-get, so only an apt-get half starts a report.
        // The other half may be written as `apt`, as the build cache docs do.
        const hasUpdate = hasAptGetUpdate(inst.args);
        const hasInstall = hasAptGetInstall(inst.args);

        if (hasUpdate && !hasAptInstall(inst.args)) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              "RUN apt-get update used without apt-get install in the same instruction. This can cause caching issues and build failures.",
              this.help,
              inst.line
            )
          );
        } else if (hasInstall && !hasAptUpdate(inst.args)) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              "RUN apt-get install used without apt-get update in the same instruction. Always combine them to ensure up-to-date package installation.",
              this.help,
              inst.line
            )
          );
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Combine `apt-get update` and `apt-get install` in the same RUN instruction (e.g. `RUN apt-get update && apt-get install -y --no-install-recommends <package> && rm -rf /var/lib/apt/lists/*`).",
  key: "docker-doctor/combine-apt-update-install",
  message: "Combine apt-get update and apt-get install",
};

// An actual pipefail setting: the option must appear adjacent to its flag
// (`-o pipefail`, `-euo pipefail`, repeated `-o errexit -o pipefail`, or a
// shell invoked with `-o pipefail`). Matching the flag directly (rather than
// a shell name) also works inside joined exec-form argv, and cannot backtrack
// pathologically. Known limitation: the word inside quotes (e.g.
// `echo "set -o pipefail" >> .bashrc`) still matches.
export const PIPEFAIL_SETTING_RE = /(?:^|\s)-[A-Za-z]*o\s+pipefail\b/u;

const HAS_PIPE_RE = /(?<!\|)\|(?!\|)/u;

// Shell text where a `|` is not a pipe:
// - A backslash escapes the next character, so `s/a\|b/c/` holds no pipe.
// - `$(( ))` and `${ }` hold arithmetic and parameter words.
// - A `case` pattern list ends in `)` and follows `in` or a `;;` terminator,
//   so the bar in `x86_64|amd64)` separates alternatives. `$(a|b)` has no such
//   lead, so it still reads as a pipe.
const ESCAPED_CHAR_RE = /\\[\s\S]/gu;

const CASE_PATTERN_RE = /(?:(?<![\w-])in\s|;;&?|;&)\s*\(?[^\s()&;]+\)/gu;

interface ExpansionSpan {
  close: string;
  depth: number;
  open: string;
  start: string;
}

const EXPANSION_SPANS: readonly ExpansionSpan[] = [
  { close: ")", depth: 2, open: "(", start: "$((" },
  { close: "}", depth: 1, open: "{", start: "${" },
];

// Replaces each balanced span with a space. An unterminated span runs to the
// end of the text.
const blankSpans = (text: string, span: ExpansionSpan): string => {
  let result = "";
  let index = 0;
  let found = text.indexOf(span.start, index);

  while (found !== -1) {
    result += text.slice(index, found);
    let { depth } = span;
    index = found + span.start.length;

    while (index < text.length && depth > 0) {
      if (text[index] === span.open) {
        depth += 1;
      } else if (text[index] === span.close) {
        depth -= 1;
      }

      index += 1;
    }

    result += " ";
    found = text.indexOf(span.start, index);
  }

  return result + text.slice(index);
};

const withoutNonPipeBars = (text: string): string => {
  let result = text.replace(ESCAPED_CHAR_RE, " ");

  for (const span of EXPANSION_SPANS) {
    result = blankSpans(result, span);
  }

  return result.replace(CASE_PATTERN_RE, " ");
};

// A single `&` that is not `&&` and not part of a redirection (`2>&1`,
// `&>file`, `<&3`) starts a background job.
const BACKGROUND_RE = /(?<![&<>|])&(?![&>])/u;

// The shell runs each part of a pipeline and each background job in a
// subshell, so `exec` there replaces the subshell and /bin/sh stays PID 1.
const runsInSubshell = (args: string): boolean => {
  const text = withoutNonPipeBars(maskQuotedText(args));

  return HAS_PIPE_RE.test(text) || BACKGROUND_RE.test(text);
};

const ENV_ASSIGNMENT_RE = /^[A-Za-z_]\w*=/u;
const SHELL_OPERATOR_OR_REDIRECT_RE = /^(?:[&|;<>]|\d+[<>])/u;

// `exec` replaces the shell with the command, so the command gets the
// signals. The Dockerfile reference tells shell-form ENTRYPOINT users to
// start with it. Leading NAME=value words do not change that.
const startsWithExec = (args: string): boolean => {
  const words = splitShellWords(args);
  const first = words.findIndex((word) => !ENV_ASSIGNMENT_RE.test(word));

  if (first === -1 || words[first] !== "exec") {
    return false;
  }

  const command = words[first + 1];

  return (
    command !== undefined &&
    !SHELL_OPERATOR_OR_REDIRECT_RE.test(command) &&
    !runsInSubshell(args)
  );
};

interface InstructionWithShell {
  inst: DockerfileInstruction;
  /** Args of the SHELL instruction in effect, or null for Docker's default. */
  shell: string | null;
}

// FROM <previous stage> inherits that stage's image config — SHELL
// included (verified against BuildKit); FROM a fresh base image, or the
// reserved empty stage `scratch`, resets it to the Docker default. A
// SHELL instruction replaces it for the rest of the current stage.
// NOTE: FROM ${VAR} (variable base) misses the map lookup and silently
// resets — fails safe (extra warning, never a missed one).
const withShellInEffect = (
  instructions: readonly DockerfileInstruction[]
): InstructionWithShell[] => {
  const stageShells = new Map<string, string | null>();
  let shell: string | null = null;
  let currentStage: string | null = null;

  return instructions.map((inst) => {
    if (inst.instruction === "FROM") {
      const { base, stage } = parseFromArgs(inst.args);

      const parentStage = isScratch(base)
        ? null
        : (base?.toLowerCase() ?? null);

      shell =
        parentStage === null ? null : (stageShells.get(parentStage) ?? null);
      currentStage = stage?.toLowerCase() ?? null;
    } else if (inst.instruction === "SHELL") {
      shell = inst.args;
    }

    if (
      hasText(currentStage) &&
      (inst.instruction === "FROM" || inst.instruction === "SHELL")
    ) {
      stageShells.set(currentStage, shell);
    }

    return { inst, shell };
  });
};

export const useExecForm: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const { inst, shell } of withShellInEffect(instructions)) {
      const takesExecForm =
        inst.instruction === "CMD" || inst.instruction === "ENTRYPOINT";

      // Bracket-wrapped args that are not a JSON string array still run under
      // /bin/sh -c, so they count as shell form. Docker's JSONArgsRecommended
      // check stays quiet once SHELL is set, because shell form is then a
      // conscious choice.
      if (
        takesExecForm &&
        shell === null &&
        parseExecForm(inst.args) === null &&
        !startsWithExec(inst.args)
      ) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `${inst.instruction} instruction uses shell form instead of exec form. In shell form, the command runs under '/bin/sh -c', which does not pass signals to child processes.`,
            this.help,
            inst.line
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: 'Write CMD/ENTRYPOINT instructions as JSON arrays (e.g. `ENTRYPOINT ["node", "index.js"]`) so OS signals (like SIGTERM) are forwarded correctly.',
  key: "docker-doctor/use-exec-form",
  message: "Use exec form for CMD and ENTRYPOINT",
};

// `cd` only where a command can start: line start, or after a list/pipe
// separator or a subshell open. Path segments (/opt/cd) and words never sit
// in command position.
const CD_COMMAND_RE = /(?:^|&&|\|\||;|\||\(|`|\$\()\s*cd(?=\s|$)/u;

// SHELL takes exec form; joined, its argv is the prefix every shell-form RUN
// is wrapped in (e.g. /bin/bash -o pipefail -c). Any other spelling is
// rejected by Docker, so it cannot be enabling pipefail.
const shellDirectiveEnablesPipefail = (args: string): boolean => {
  const argv = parseExecForm(args);

  return argv !== null && PIPEFAIL_SETTING_RE.test(argv.join(" "));
};

const NON_POSIX_SHELLS = new Set(["cmd", "powershell", "pwsh"]);
const PATH_SEPARATOR_RE = /[\\/]/u;
const EXE_SUFFIX_RE = /\.exe$/u;

// cmd and PowerShell have no `pipefail`, so a pipe under them cannot be made
// safe that way. The program is argv[0], whatever its directory or case.
const shellDirectiveIsNonPosix = (args: string): boolean => {
  const program = parseExecForm(args)?.[0];

  if (program === undefined) {
    return false;
  }

  const name = (program.split(PATH_SEPARATOR_RE).at(-1) ?? "")
    .toLowerCase()
    .replace(EXE_SUFFIX_RE, "");

  return NON_POSIX_SHELLS.has(name);
};

const POSIX_SHELLS = new Set([
  "ash",
  "bash",
  "dash",
  "ksh",
  "mksh",
  "sh",
  "zsh",
]);

const NON_SHELL_INTERPRETERS = new Set([
  "node",
  "nodejs",
  "perl",
  "php",
  "python",
  "ruby",
]);

const PROGRAM_STEM_RE = /^[a-z]+/u;

// `/usr/bin/python3.12` names python.
const programName = (path: string): string =>
  PROGRAM_STEM_RE.exec(
    (path.split(PATH_SEPARATOR_RE).at(-1) ?? "").toLowerCase()
  )?.[0] ?? "";

// The text a shell parses for a RUN. A heredoc body is a script for whatever
// runs it, so its `|` is only a shell pipe when that is a shell: BuildKit
// runs a body with a `#!` line through that interpreter, and `RUN python3
// <<EOF` feeds the body to python3. Then only the header is shell.
const shellTextOf = (inst: DockerfileInstruction): string => {
  const header = inst.heredocHeader;

  if (header === undefined) {
    return inst.args;
  }

  const body = inst.args.slice(header.length).trimStart();

  if (body.startsWith("#!")) {
    const [interpreter = "", ...rest] = splitShellWords(body.slice(2));

    const name =
      programName(interpreter) === "env"
        ? programName(rest.find((word) => !word.startsWith("-")) ?? "")
        : programName(interpreter);

    return POSIX_SHELLS.has(name) ? inst.args : header;
  }

  const command = splitShellWords(stripRunFlags(header)).find(
    (word) => !word.startsWith("<<")
  );

  return command !== undefined &&
    NON_SHELL_INTERPRETERS.has(programName(command))
    ? header
    : inst.args;
};

// True when a RUN pipes without pipefail. SHELL only applies to shell-form
// RUN; exec-form RUN runs its own argv directly, so check the argv for
// pipefail instead. Exec-form argv elements arrive already unquoted, so a
// pipe inside them is a real pipe; shell-form text is masked so a `|` inside
// a quoted argument (grep -E "foo|bar") does not read as a pipeline.
const pipesWithoutPipefail = (
  args: string,
  shellHasPipefail: boolean,
  shellIsNonPosix: boolean
): boolean => {
  const execArgv = parseExecForm(args);

  if (execArgv === null && shellIsNonPosix) {
    return false;
  }

  const pipeText = withoutNonPipeBars(
    execArgv === null ? maskQuotedText(args) : execArgv.join(" ")
  );

  if (!HAS_PIPE_RE.test(pipeText)) {
    return false;
  }

  const pipefailConfigured =
    execArgv === null
      ? shellHasPipefail || PIPEFAIL_SETTING_RE.test(args)
      : PIPEFAIL_SETTING_RE.test(execArgv.join(" "));

  return !pipefailConfigured;
};

export const usePipefail: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const { inst, shell } of withShellInEffect(instructions)) {
      if (
        inst.instruction === "RUN" &&
        pipesWithoutPipefail(
          shellTextOf(inst),
          shell !== null && shellDirectiveEnablesPipefail(shell),
          shell !== null && shellDirectiveIsNonPosix(shell)
        )
      ) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            "RUN instruction uses a pipe (|) but does not configure 'pipefail'. If a command in the pipe fails, the step may still succeed silently.",
            this.help,
            inst.line
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: 'Choose a shell that supports `pipefail`: use the exec form (`RUN ["/bin/bash", "-c", "set -o pipefail && ..."]`), or set `SHELL ["/bin/bash", "-o", "pipefail", "-c"]` at the top of the stage. `set -o pipefail &&` alone works where `/bin/sh` supports the option, such as on Alpine, but not on every Debian-based image.',
  key: "docker-doctor/use-pipefail",
  message: "Use pipefail to catch pipeline command failures",
};

// BuildKit strips one pair of surrounding quotes from the WORKDIR path, which
// is how a path with spaces is written: `WORKDIR "/my app"`.
const SURROUNDING_QUOTES_RE = /^(?<quote>["'])(?<inner>.*)\k<quote>$/u;

export const absoluteWorkdir: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of instructions) {
      if (inst.instruction === "WORKDIR") {
        const trimmed = inst.args.trim();

        const path =
          SURROUNDING_QUOTES_RE.exec(trimmed)?.groups?.inner ?? trimmed;

        const isAbsolute = /^(?:\/|\\|\$|[a-zA-Z]:)/u.test(path);

        if (!isAbsolute) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `WORKDIR specifies a relative path '${path}'. For clarity and reliability, always use absolute paths.`,
              this.help,
              inst.line
            )
          );
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Always specify absolute paths for WORKDIR instructions (e.g. `WORKDIR /app`).",
  key: "docker-doctor/absolute-workdir",
  message: "Use absolute paths for WORKDIR",
};

export const avoidRunCd: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of instructions) {
      // Exec-form RUN ["sh", "-c", "cd /app && make"] keeps its whole
      // command inside quotes and is intentionally not flagged: this rule is
      // about shell-form layering.
      if (
        inst.instruction === "RUN" &&
        CD_COMMAND_RE.test(maskQuotedText(stripRunFlags(inst.args)))
      ) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            "Avoid using 'cd' in RUN instructions. Use WORKDIR instead to change the working directory stably across layers.",
            this.help,
            inst.line
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "info",
  help: "Use the WORKDIR instruction instead of `cd` inside RUN to establish directory context.",
  key: "docker-doctor/avoid-run-cd",
  message: "Avoid changing directories with cd in RUN",
};

const PACKAGE_LIST_START_RE =
  /(?<![\w-])(?:(?:apt-get|yum|dnf)(?:\s+-\S+)*\s+install|apk\s+add)\b/gu;

const SHELL_SEPARATOR_RE = /[;|]|&&/u;

// `>/dev/null`, `2>&1` and `&>log` end a list of packages.
const REDIRECT_RE = /^(?:\d*|&)[<>]/u;

// A word, except the lone backslash that continues a line.
const WORD_RE = /(?!\\(?:\s|$))\S+/gu;

// A version needs quotes around it when it starts with `<` or `>`, which the
// shell would read as a redirect: `apk add 'nodejs>18'`.
const VERSION_START_RE = /[=<>~]/u;

// `php"$VERSION"-cli` quotes a part of the name, and the backslash of
// `curl\` continues the line.
const NAME_SYNTAX_RE = /["'\\]/gu;

// A newline with no backslash before it. In a heredoc body it ends the
// command. A `\`-continued RUN has none.
const UNCONTINUED_NEWLINE_RE = /\r\n(?<!\\[ \t]*\r\n)|\n(?<!\\[ \t]*\n)/u;

// A backslash at the end of a shell comment does not continue it.
const COMMENT_LINE_RE = /^[ \t]*#.*$/gmu;

// Options whose value is the next word, as listed in apt-get(8), apk(8) and
// apk-add(8). `apk add --virtual .build-deps gcc` names a group, not a
// package.
const APT_GET_VALUE_OPTIONS = new Set([
  "-a",
  "--host-architecture",
  "-c",
  "--config-file",
  "-o",
  "--option",
  "-P",
  "--build-profiles",
  "-t",
  "--target-release",
  "--default-release",
  "--with-source",
]);

const APK_VALUE_OPTIONS = new Set([
  "--arch",
  "--cache-dir",
  "--cache-max-age",
  "--keys-dir",
  "-p",
  "--root",
  "--repositories-file",
  "-X",
  "--repository",
  "--repository-config",
  "--timeout",
  "-t",
  "--virtual",
]);

const NO_VALUE_OPTIONS = new Set<string>();

const valueOptionsFor = (command: string): Set<string> => {
  if (command.startsWith("apt-get")) {
    return APT_GET_VALUE_OPTIONS;
  }

  if (command.startsWith("apk")) {
    return APK_VALUE_OPTIONS;
  }

  return NO_VALUE_OPTIONS;
};

interface PackageList {
  names: string[];
  spansLines: boolean;
  /** Where the list ends, counted from the install verb. */
  end: number;
}

// The words after the install verb up to the next shell separator, minus
// options, their values and continuation backslashes. Everything past that
// point belongs to another command, so it is not part of the list.
const readPackageList = (verb: string, rest: string): PackageList => {
  const names: string[] = [];
  const valueOptions = valueOptionsFor(verb);
  let firstIndex = 0;
  let lastIndex = 0;
  let end = rest.length;
  let isOptionValue = false;

  for (const { 0: word, index } of rest.matchAll(WORD_RE)) {
    if (SHELL_SEPARATOR_RE.test(word) || REDIRECT_RE.test(word)) {
      end = index;
      break;
    }

    if (isOptionValue) {
      isOptionValue = false;
    } else if (word.startsWith("-")) {
      isOptionValue = valueOptions.has(word);
    } else {
      if (names.length === 0) {
        firstIndex = index;
      }

      lastIndex = index;

      const [name] = word
        .replaceAll(NAME_SYNTAX_RE, "")
        .split(VERSION_START_RE, 1);

      names.push(name);
    }
  }

  return {
    end,
    names,
    spansLines: rest.slice(firstIndex, lastIndex).includes("\n"),
  };
};

// The default comparator orders by code unit, so the verdict does not depend
// on the machine's locale.
const isSorted = (names: string[]): boolean => {
  const sorted = names.toSorted();

  return names.every((name, index) => name === sorted[index]);
};

const hasUnsortedMultilineList = (raw: string): boolean => {
  const commands = raw
    .replaceAll(COMMENT_LINE_RE, "")
    .split(UNCONTINUED_NEWLINE_RE);

  for (const command of commands) {
    let listEnd = 0;

    for (const { 0: verb, index } of command.matchAll(PACKAGE_LIST_START_RE)) {
      // An install verb among the words of a list is read once, which keeps
      // the scan linear.
      if (index >= listEnd) {
        const start = index + verb.length;
        const list = readPackageList(verb, command.slice(start));

        if (list.spansLines && !isSorted(list.names)) {
          return true;
        }

        listEnd = start + list.end;
      }
    }
  }

  return false;
};

export const sortMultilineArgs: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of instructions) {
      if (inst.instruction === "RUN") {
        const { raw } = inst;

        const isPackageInstall =
          hasAptGetInstall(raw) ||
          raw.includes("apk add") ||
          raw.includes("yum install") ||
          raw.includes("dnf install");

        if (isPackageInstall && hasUnsortedMultilineList(raw)) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              "Multi-line package arguments are not sorted alphanumerically. Keeping them sorted makes maintenance easier and prevents duplicates.",
              this.help,
              inst.line
            )
          );
        }
      }
    }

    return diagnostics;
  },
  defaultSeverity: "info",
  help: "Sort multi-line package installation lists (e.g. apk/apt package lists) alphabetically.",
  key: "docker-doctor/sort-multiline-args",
  message: "Sort multi-line arguments alphanumerically",
};

const USERADD_COMMAND_RE = /^(?:.*\/)?useradd$/u;
const SHORT_OPTION_CLUSTER_RE = /^-[^-]/u;
const ENV_ASSIGNMENT_WORD_RE = /^[A-Za-z_]\w*=/u;
const SHELL_COMMAND_FLAG_RE = /^-\w*c$/u;
const SHELL_NAME_RE = /(?:^|\/)(?:ba|da|a|z|k)?sh$/u;

// hadolint's DL3046 reads a UID of six or more digits as large. Docker's own
// guidance names no cut-off, only "large UIDs". A smaller UID such as 65532
// still makes a sparse lastlog of about 19 MB, which this rule accepts as a
// miss rather than warn every `useradd -u 1000`.
const LARGE_UID_RE = /^\d{6,}$/u;

// useradd's short options that take a value, from the shadow-utils getopt
// string `b:c:d:De:f:g:G:hk:K:lmMNop:rR:P:s:u:U` plus SELinux's `Z:`.
const USERADD_VALUE_OPTION_RE = /[bcdefgGkKpRPsuZ]/u;

interface UseraddOptions {
  noLogInit: boolean;
  uid: string | null;
}

// Reads a short option cluster and returns how many words it used. `-l` is
// the short spelling of `--no-log-init`, and short options cluster
// (`useradd -rl app`). In `-lu1000` the `l` is a flag, but in `-u1000l` or
// `-gwheel` it is part of the value. A value that is not attached
// (`-u 1000`) is the next word.
const readShortOptions = (
  words: string[],
  index: number,
  options: UseraddOptions
): number => {
  const cluster = words[index].slice(1);
  const valueAt = cluster.search(USERADD_VALUE_OPTION_RE);
  const flags = valueAt === -1 ? cluster : cluster.slice(0, valueAt);

  if (flags.includes("l")) {
    options.noLogInit = true;
  }

  if (valueAt === -1) {
    return 1;
  }

  const attached = cluster.slice(valueAt + 1);

  if (cluster[valueAt] === "u") {
    options.uid = attached === "" ? (words[index + 1] ?? null) : attached;
  }

  return attached === "" ? 2 : 1;
};

const readUseraddOptions = (words: string[]): UseraddOptions => {
  const options: UseraddOptions = { noLogInit: false, uid: null };
  let index = 0;

  while (index < words.length) {
    const word = words[index];

    if (word === "--no-log-init") {
      options.noLogInit = true;
      index += 1;
    } else if (word === "--uid") {
      options.uid = words[index + 1] ?? null;
      index += 2;
    } else if (word.startsWith("--uid=")) {
      options.uid = word.slice("--uid=".length);
      index += 1;
    } else if (SHORT_OPTION_CLUSTER_RE.test(word)) {
      index += readShortOptions(words, index, options);
    } else {
      index += 1;
    }
  }

  return options;
};

// Words that open a command without being the command. In POSIX grammar the
// word after one of them is in command position.
const SHELL_KEYWORDS = new Set([
  "!",
  "{",
  "do",
  "elif",
  "else",
  "if",
  "then",
  "until",
  "while",
]);

// Commands that run the command in their next non-option word, with the
// options that take a value as their own next word. A short option written
// with its value attached (`-n1`, `-I{}`) needs no entry.
const COMMAND_WRAPPERS = new Map<string, ReadonlySet<string>>([
  ["command", new Set<string>()],
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string"])],
  ["exec", new Set(["-a"])],
  ["nice", new Set(["-n", "--adjustment"])],
  [
    "sudo",
    new Set([
      "-C",
      "-D",
      "-g",
      "-h",
      "-p",
      "-R",
      "-r",
      "-t",
      "-T",
      "-U",
      "-u",
      "-c",
      "--chdir",
      "--chroot",
      "--close-from",
      "--command-timeout",
      "--group",
      "--host",
      "--login-class",
      "--other-user",
      "--prompt",
      "--role",
      "--type",
      "--user",
    ]),
  ],
  ["time", new Set(["-f", "--format", "-o", "--output"])],
  [
    "xargs",
    new Set([
      "-a",
      "-d",
      "-E",
      "-I",
      "-L",
      "-n",
      "-P",
      "-s",
      "--arg-file",
      "--delimiter",
      "--max-args",
      "--max-chars",
      "--max-procs",
    ]),
  ],
]);

// `command -v useradd` and `command -V useradd` look the name up and run
// nothing.
const COMMAND_LOOKUP_OPTION_RE = /^-[^-]*[vV]/u;

const baseName = (word: string): string =>
  word.slice(word.lastIndexOf("/") + 1);

// How many words the option at `word` takes: itself, plus the next word when
// the option wants a separate value.
const optionWordCount = (
  word: string,
  valueOptions: ReadonlySet<string>
): number => {
  if (word.startsWith("--")) {
    return !word.includes("=") && valueOptions.has(word) ? 2 : 1;
  }

  for (let index = 1; index < word.length; index += 1) {
    if (valueOptions.has(`-${word[index]}`)) {
      return index === word.length - 1 ? 2 : 1;
    }
  }

  return 1;
};

// The index of the first word after the wrapper's options, or the word count
// when the wrapper runs nothing.
const skipWrapperOptions = (
  words: string[],
  start: number,
  wrapper: string
): number => {
  const valueOptions = COMMAND_WRAPPERS.get(wrapper) ?? new Set<string>();
  let index = start;

  while (index < words.length) {
    const word = words[index];

    if (word === "--") {
      return index + 1;
    }

    if (!word.startsWith("-") || word === "-") {
      break;
    }

    if (wrapper === "command" && COMMAND_LOOKUP_OPTION_RE.test(word)) {
      return words.length;
    }

    index += optionWordCount(word, valueOptions);
  }

  return index;
};

// The words of `command` from the one that names the command it runs.
// Leading `NAME=value` assignments, a shell keyword such as `then` or `!`,
// and a wrapper such as `sudo -E` or `env NAME=value` come before it.
const commandWords = (command: string): string[] => {
  const words = splitShellWords(command);
  let index = 0;

  while (index < words.length) {
    const word = words[index];
    const wrapper = baseName(word);

    if (ENV_ASSIGNMENT_WORD_RE.test(word) || SHELL_KEYWORDS.has(word)) {
      index += 1;
    } else if (COMMAND_WRAPPERS.has(wrapper)) {
      index = skipWrapperOptions(words, index + 1, wrapper);
    } else {
      break;
    }
  }

  return words.slice(index);
};

// Only a command that names useradd can be one, so the rest skip word
// splitting.
const useraddCandidates = (script: string): string[][] => {
  const candidates: string[][] = [];

  for (const command of splitShellCommands(script)) {
    if (command.includes("useradd")) {
      candidates.push(commandWords(command));
    }
  }

  return candidates;
};

// `RUN <<EOF`: the shell runs the heredoc body as its script. The parser joins
// the body lines with spaces into `args`, which hides the line breaks, so the
// body is read from `raw`, where each line stands as written.
const HEREDOC_SCRIPT_RE =
  /^<<-?(?<quote>['"]?)(?<delimiter>[^\s'"<>;&|()]+)\k<quote>(?:\s|$)/u;

const heredocScript = (inst: DockerfileInstruction): string | null => {
  const delimiter = HEREDOC_SCRIPT_RE.exec(stripRunFlags(inst.args))?.groups
    ?.delimiter;

  if (delimiter === undefined) {
    return null;
  }

  const lines = inst.raw.split("\n");
  const opener = lines.findIndex((line) => line.includes("<<"));

  const closer = lines.findIndex(
    (line, index) => index > opener && line.trim() === delimiter
  );

  return lines.slice(opener + 1, closer === -1 ? undefined : closer).join("\n");
};

// The simple commands of one RUN. Exec form is its own argv, and a shell
// started with -c runs the script in its next argument.
const runCommandWords = (inst: DockerfileInstruction): string[][] => {
  const script = heredocScript(inst);

  if (script !== null) {
    return useraddCandidates(script);
  }

  const argv = parseExecForm(inst.args);

  if (argv === null) {
    return useraddCandidates(stripRunFlags(inst.args));
  }

  const [shell, ...rest] = argv;

  // Options such as `-o pipefail` or `-e` can come before `-c`. Only a real
  // shell reads the next word as a script, so `useradd -c comment` stays argv.
  if (shell !== undefined && SHELL_NAME_RE.test(shell)) {
    const flagIndex = rest.findIndex((word) =>
      SHELL_COMMAND_FLAG_RE.test(word)
    );

    const commandScript = flagIndex === -1 ? undefined : rest[flagIndex + 1];

    if (commandScript !== undefined && commandScript !== "") {
      return useraddCandidates(commandScript);
    }
  }

  return [argv];
};

// True when a `useradd` in this RUN sets a large UID without `-l`. The flag
// must belong to the same command as `useradd`, so `useradd app && ls -l`
// has none.
const useraddWritesLoginLogs = (inst: DockerfileInstruction): boolean =>
  inst.args.includes("useradd") &&
  runCommandWords(inst).some(([command, ...words]) => {
    if (command === undefined || !USERADD_COMMAND_RE.test(command)) {
      return false;
    }

    const { noLogInit, uid } = readUseraddOptions(words);

    return !noLogInit && uid !== null && LARGE_UID_RE.test(uid);
  });

export const useraddNoLogInit: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of instructions) {
      if (inst.instruction === "RUN" && useraddWritesLoginLogs(inst)) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            "RUN instruction runs 'useradd' with a large UID and without '--no-log-init'. A large UID makes useradd write a very large sparse lastlog file, and Go's sparse tar archive bug can then use excessive disk space.",
            this.help,
            inst.line
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "warning",
  help: "Pass `--no-log-init` or its short form `-l` to useradd when it sets a large UID (e.g., `RUN useradd --no-log-init -r -u 1000000 -g mygroup myuser`).",
  key: "docker-doctor/useradd-no-log-init",
  message: "Use --no-log-init with useradd",
};

export const bestPracticesRules = [
  requireHealthcheck,
  preferCopyOverAdd,
  useExecForm,
  requireLabels,
  combineAptUpdateInstall,
  usePipefail,
  absoluteWorkdir,
  avoidRunCd,
  sortMultilineArgs,
  useraddNoLogInit,
];
