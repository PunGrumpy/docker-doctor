import { parseCopyArgs } from "../parsers/add-args";
import { collectStages, shippedStages } from "../parsers/build-stages";
import type { BuildStage } from "../parsers/build-stages";
import { splitBuilderFlags } from "../parsers/builder-flags";
import { splitBuildKitWords } from "../parsers/buildkit-words";
import { DEFAULT_ESCAPE } from "../parsers/dockerfile-directives";
import { parseExecForm } from "../parsers/exec-form";
import {
  collectGlobalArgDefaults,
  isScratch,
  parseFromArgs,
  resolveFromVariables,
} from "../parsers/image-ref";
import { toTriggerInstruction } from "../parsers/onbuild-trigger";
import { stringCommands } from "../parsers/printed-commands";
import {
  baseName,
  readRunScript,
  runCommandWords,
  runExecForm,
} from "../parsers/run-commands";
import { readShellScript } from "../parsers/shell-script";
import { splitShellWords } from "../parsers/shell-words";
import { visitWithVariables } from "../parsers/stage-variables";
import type { StageVariables } from "../parsers/stage-variables";
import { hasText } from "../text";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
  RuleCategory,
} from "../types/index";
import { createCommandDiagnostic, createDiagnostic } from "./create-diagnostic";
import {
  isApt,
  packageOptionWidth,
  readPackageCommands,
} from "./package-managers";
import type { PackageCommand } from "./package-managers";
import { quoteArguments, quoteText } from "./quote-text";
import { readCopySource, readMountSource } from "./security";

const BEST_PRACTICES = "Best Practices" satisfies RuleCategory;

// What the COPY or the RUN takes files from.
const fileSources = (inst: DockerfileInstruction): (string | undefined)[] => {
  const { args, heredocHeader, instruction } =
    toTriggerInstruction(inst) ?? inst;

  const header = heredocHeader ?? args;

  if (instruction === "COPY") {
    return [readCopySource(header)];
  }

  return instruction === "RUN"
    ? splitBuilderFlags(header, DEFAULT_ESCAPE).flags.map(readMountSource)
    : [];
};

// Whether the last stage takes in every other one, through a FROM or a `from=`.
// Any stage that it leaves alone is there for a build with a `--target`.
const usesEveryStage = (stages: BuildStage[]): boolean => {
  const byName = new Map(stages.map(({ name }, index) => [name, index]));
  const used = new Set([stages.length - 1]);

  for (const index of used) {
    const { instructions, parent } = stages[index];

    const sources = instructions.flatMap(fileSources);

    for (const next of [
      parent,
      ...sources.map((name) =>
        hasText(name) ? (byName.get(name.toLowerCase()) ?? Number(name)) : -1
      ),
    ]) {
      if (stages[next] !== undefined) {
        used.add(next);
      }
    }
  }

  return used.size === stages.length;
};

const hasRepeatedName = (stages: BuildStage[]): boolean => {
  const names = stages.flatMap(({ name }) => name ?? []);

  return new Set(names).size < names.length;
};

const SERVICE_KEYWORDS = new Set(["CMD", "ENTRYPOINT", "EXPOSE"]);

const HEALTHCHECK_TRIGGER_RE = /^healthcheck\b/iu;

// A build argument can name a stage of the file.
const hasVariableBase = ({ from }: BuildStage): boolean =>
  parseFromArgs(from.args).base?.includes("$") === true;

// Whether the image of the only build of the file starts a service, and each
// HEALTHCHECK stands in a stage that this image does not build on.
const leavesOutHealthcheck = (
  instructions: DockerfileInstruction[]
): boolean => {
  const stages = collectStages(instructions);

  if (
    stages.length === 0 ||
    stages.some(hasVariableBase) ||
    hasRepeatedName(stages) ||
    !usesEveryStage(stages)
  ) {
    return false;
  }

  const shipped = shippedStages(stages).flatMap((stage) => stage.instructions);

  return (
    shipped.some(({ instruction }) => SERVICE_KEYWORDS.has(instruction)) &&
    !shipped.some(
      ({ args, instruction }) =>
        instruction === "HEALTHCHECK" ||
        (instruction === "ONBUILD" && HEALTHCHECK_TRIGGER_RE.test(args))
    )
  );
};

export const requireHealthcheck: DockerfileRule = {
  anchor: "file",
  category: BEST_PRACTICES,
  check(instructions, file, context) {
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

    // A Compose service that writes its own Dockerfile may name a target.
    if (
      hasHealthcheck &&
      context?.build === undefined &&
      leavesOutHealthcheck(instructions)
    ) {
      return [
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          "The final image has no HEALTHCHECK, because the one in this file is in a stage that it does not build on. Containers running services should expose healthchecks to enable auto-healing.",
          this.help,
          1
        ),
      ];
    }

    return [];
  },
  defaultSeverity: "info",
  help: 'Add a HEALTHCHECK whose probe is a command the image ships. Slim images have no curl, so for Node 18 or later use `HEALTHCHECK CMD ["node", "-e", "fetch(\'http://localhost:3000/\').then((r) => process.exit(r.ok ? 0 : 1))"]`, and on Alpine use `HEALTHCHECK CMD wget -q --spider http://localhost:3000/ || exit 1`.',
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
  ".tb2",
  ".tz2",
  ".taz",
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

// `rootfs.tar.*` and `rootfs.t?z` match archives of any compression.
const mayMatchArchive = (src: string): boolean => {
  const name = src.slice(src.lastIndexOf("/") + 1);
  const glob = Math.max(...["*", "?", "["].map((it) => name.lastIndexOf(it)));
  const head = name.slice(0, Math.max(0, glob));

  return head.includes(".tar") || head.endsWith(".t");
};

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
          !mayMatchArchive(lower) &&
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
          createCommandDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            {
              after: ". COPY is simpler and less prone to magic side effects.",
              before: "ADD instruction used for regular files:",
              command: quoteArguments(inst.heredocHeader ?? inst.args),
            },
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
    let fromLine = instructions[0]?.line ?? 1;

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

// The commands of apt that read the package lists which an update fetched.
const LIST_READERS = new Set([
  "build-dep",
  "dist-upgrade",
  "download",
  "dselect-upgrade",
  "full-upgrade",
  "install",
  "reinstall",
  "satisfy",
  "source",
  "upgrade",
]);

const aptCommands = (commands: string[][]): PackageCommand[] =>
  readPackageCommands(commands).filter((command) => isApt(command));

// `apt-get install --update`, or `-yU`, fetches the lists before it installs.
const APT_UPDATE_OPTION_RE = /^(?:--update|-[A-TV-Za-z]*U[A-Za-z]*)$/u;

const updatesFirst = ({ words }: PackageCommand): boolean =>
  words.some((word) => APT_UPDATE_OPTION_RE.test(word));

const isAptUpdate = (command: PackageCommand): boolean =>
  command.verb === "update" || updatesFirst(command);

type AptIssue = "install" | "update";

// Which half of an update and an install in one RUN is missing. The rule is
// about apt-get, so only an apt-get half starts a report. The other half may be
// written as `apt`, as the build cache docs do.
const missingAptHalf = (inst: DockerfileInstruction): AptIssue | undefined => {
  const { hasFunction } = readRunScript(inst);
  const run = aptCommands(runCommandWords(inst));
  const all = [...run, ...aptCommands(stringCommands(inst))];

  const aptGet = all.filter(({ manager }) => manager === "apt-get");

  // Any command that reads the lists uses the fresh ones, so the update is not
  // left alone in the layer.
  if (
    aptGet.some(({ verb }) => verb === "update") &&
    !all.some(({ verb }) => LIST_READERS.has(verb))
  ) {
    return "install";
  }

  if (
    !aptGet.some(
      (command) => command.verb === "install" && !updatesFirst(command)
    )
  ) {
    return undefined;
  }

  const update = run.findIndex(isAptUpdate);
  const install = run.findLastIndex(({ verb }) => verb === "install");

  // No order is known for a command in a string or in a function.
  const isInOrder =
    hasFunction || update === -1 || install === -1 || update < install;

  return isInOrder && all.some(isAptUpdate) ? undefined : "update";
};

export const combineAptUpdateInstall: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const inst of instructions) {
      const missing =
        inst.instruction === "RUN" ? missingAptHalf(inst) : undefined;

      if (missing !== undefined) {
        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            missing === "install"
              ? "RUN apt-get update used without apt-get install in the same instruction. This can cause caching issues and build failures."
              : "RUN apt-get install used without apt-get update in the same instruction. Always combine them to ensure up-to-date package installation.",
            this.help,
            inst.line
          )
        );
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
// (`-o pipefail`, `-euo pipefail` or a repeated `-o errexit -o pipefail`).
export const PIPEFAIL_SETTING_RE = /(?:^|\s)-[A-Za-z]*o\s+pipefail\b/u;

// The shell runs each part of a pipeline and each background job in a
// subshell, so `exec` there replaces the subshell and /bin/sh stays PID 1.
const runsInSubshell = (args: string): boolean => {
  let depth = 0;

  return readShellScript(args).events.some(({ kind }) => {
    if (kind === "open") {
      depth += 1;
    } else if (kind === "close") {
      depth -= 1;
    }

    return depth === 0 && (kind === "pipe" || kind === "background");
  });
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

const isShellForm = (inst: DockerfileInstruction): boolean =>
  runExecForm(inst) === null;

// `cd ..`, `cd -`, `cd /` and a bare `cd`.
const LEAVING_CD_RE = /^(?:\/|-|~|\$HOME|\$OLDPWD|\.\.(?:\/\.\.)*\/?)$/u;

// Whether a `cd` still holds where the RUN ends. The one in a `( )` ends with it,
// and `cd src && make && cd ..` goes back.
const runsCd = (inst: DockerfileInstruction): boolean => {
  const targets = readRunScript(inst).commands.flatMap(
    ({ isInSubshell, words: [program, ...args] }) =>
      program === "cd" && !isInSubshell
        ? [args.find((arg) => arg === "-" || !arg.startsWith("-")) ?? "~"]
        : []
  );

  return (
    targets.length === 1 ||
    (targets.length > 1 && !LEAVING_CD_RE.test(targets.at(-1) ?? ""))
  );
};

// SHELL takes exec form; joined, its argv is the prefix every shell-form RUN
// is wrapped in (e.g. /bin/bash -o pipefail -c). Any other spelling is
// rejected by Docker, so it cannot be enabling pipefail.
const enablesPipefail = (args: string): boolean => {
  const argv = parseExecForm(args);

  return argv !== null && PIPEFAIL_SETTING_RE.test(argv.join(" "));
};

const NON_POSIX_SHELLS = new Set(["cmd", "powershell", "pwsh"]);
const PATH_SEPARATOR_RE = /[\\/]/u;
const EXE_SUFFIX_RE = /\.exe$/u;

// cmd and PowerShell have no `pipefail`, so a pipe under them cannot be made
// safe that way. The program is argv[0], whatever its directory or case.
const isWindowsShell = (args: string): boolean => {
  const program = parseExecForm(args)?.[0];

  if (program === undefined) {
    return false;
  }

  const name = (program.split(PATH_SEPARATOR_RE).at(-1) ?? "")
    .toLowerCase()
    .replace(EXE_SUFFIX_RE, "");

  return NON_POSIX_SHELLS.has(name);
};

const PIPEFAIL_SETTERS_RE = /^(?:set|shopt|(?:.*\/)?(?:ba|da|a|z|mk|k)?sh)$/u;

const setsPipefail = (words: string[]): boolean =>
  PIPEFAIL_SETTERS_RE.test(words[0] ?? "") &&
  PIPEFAIL_SETTING_RE.test(words.join(" "));

// Whether the SHELL in effect leaves nothing to report about a pipe.
const isShellSafe = (shell: string | null): boolean =>
  shell !== null && (enablesPipefail(shell) || isWindowsShell(shell));

// `set -o | grep pipefail` asks whether the shell knows the option.
const listsShellOptions = (words: string[]): boolean =>
  words.join(" ") === "set -o";

// Nothing is lost when one of these stands in front of a pipe, as in
// `echo "$SUM  app.tgz" | sha256sum -c -`, because they do not fail.
const PRINTERS = new Set(["echo", "printf"]);

const isPrinter = ([program = ""]: string[]): boolean =>
  PRINTERS.has(baseName(program));

// Whether a RUN has a pipe where pipefail is not on yet. A `( )` or a `$( )`
// starts with the options of the shell around it and leaves them as they are. A
// `bash -c` starts with its own.
const pipesWithoutPipefail = (
  inst: DockerfileInstruction,
  shellHasPipefail: boolean
): boolean => {
  const outer: boolean[] = [];
  let hasPipefail = shellHasPipefail;
  let before = false;
  // Of the command right in front. None behind a `)`.
  let words: string[] = [];

  for (const event of readRunScript(inst).events) {
    if (event.kind === "command") {
      ({ words } = event);
      before = hasPipefail;
      hasPipefail ||= setsPipefail(words);
    } else if (event.kind === "shell") {
      words = [];
      outer.push(before);
      hasPipefail = setsPipefail(event.words);
    } else if (event.kind === "open") {
      outer.push(hasPipefail);
    } else if (event.kind === "close") {
      words = [];
      hasPipefail = outer.pop() ?? shellHasPipefail;
    } else if (
      event.kind === "pipe" &&
      !hasPipefail &&
      !listsShellOptions(words) &&
      !isPrinter(words)
    ) {
      return true;
    }
  }

  return false;
};

export const usePipefail: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    for (const { inst, shell } of withShellInEffect(instructions)) {
      if (
        inst.instruction === "RUN" &&
        pipesWithoutPipefail(inst, isShellForm(inst) && isShellSafe(shell))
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

const ABSOLUTE_PATH_RE = /^(?:[/\\]|[A-Za-z]:)/u;

// A path of Windows, whose separator BuildKit's lexer would read as an escape.
const WINDOWS_PATH_RE = /^(?:\\|[A-Za-z]:)/u;

// The path without its quotes, which may stand around a part of it only:
// `"${APP_HOME}"/data`. Undefined when a part of it is not known.
const workdirPath = (
  written: string,
  variables: StageVariables
): string | undefined => {
  const text =
    splitBuildKitWords(written, false)
      ?.map((word) => word.text)
      .join(" ") ?? written;

  const path = variables.expand(text);

  return path === "" || path.startsWith("$") ? undefined : path;
};

export const absoluteWorkdir: DockerfileRule = {
  category: BEST_PRACTICES,
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];

    visitWithVariables(instructions, (inst, variables) => {
      const written = inst.args.trim();

      if (inst.instruction !== "WORKDIR" || WINDOWS_PATH_RE.test(written)) {
        return;
      }

      const path = workdirPath(written, variables);

      if (path !== undefined && !ABSOLUTE_PATH_RE.test(path)) {
        const shown =
          SURROUNDING_QUOTES_RE.exec(written)?.groups?.inner ?? written;

        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `WORKDIR specifies a relative path ${quoteText(shown)}. For clarity and reliability, always use absolute paths.`,
            this.help,
            inst.line
          )
        );
      }
    });

    // The visit goes from stage to stage, and a report follows the file.
    return diagnostics.toSorted((a, b) => (a.line ?? 0) - (b.line ?? 0));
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
      // Exec-form RUN ["sh", "-c", "cd /app && make"] is intentionally not
      // flagged: this rule is about shell-form layering.
      if (inst.instruction === "RUN" && isShellForm(inst) && runsCd(inst)) {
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

const PACKAGE_MANAGER_RE =
  /(?<![\w-])(?:apk|apt(?:-get)?|dnf5?|microdnf|yum)(?!\S)/gu;

// Every other manager of the pattern installs with `install`.
const APK_INSTALL_VERB = "add";

const SHELL_SEPARATOR_RE = /[;|]|&&/u;

// `>/dev/null`, `2>&1` and `&>log` end a list of packages.
const REDIRECT_RE = /^(?:\d*|&)[<>]/u;

// Nothing here knows which packages `{{ packages }}` or `{% if dev %}` gives.
const TEMPLATE_TAG_RE = /\{\{|\{%|^\{#/u;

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

// `$PHP` in `$PHP-cli`, or the whole of `$PACKAGES`.
const LEADING_EXPANSION_RE = /^\$(?:\w+|\{[^}]*\})/u;

const SUBSTITUTION_START_RE = /\$\(|\u0060/u;
const SUBSTITUTION_EDGE_RE = /\$\(|[()\u0060]/gu;

// How many substitutions are open behind a word, as in `$(cat list.txt)`. The
// names that one prints are not known.
const openSubstitutions = (word: string, open: number): number => {
  let depth = open;

  for (const [edge] of word.matchAll(SUBSTITUTION_EDGE_RE)) {
    const isClosing = edge === ")" || (edge === "`" && depth > 0);

    depth = Math.max(0, depth + (isClosing ? -1 : 1));
  }

  return depth;
};

interface PackageList {
  names: string[];
  spansLines: boolean;
  /** Where the list ends, counted from the name of the manager. */
  end: number;
}

const LIST_END_RES = [SHELL_SEPARATOR_RE, REDIRECT_RE, TEMPLATE_TAG_RE];

// The words after the install verb up to the next shell separator or template
// tag, minus options, their values and continuation backslashes. Everything
// past that point is not part of the list, or is not known.
const readPackageList = (manager: string, rest: string): PackageList => {
  const installVerb = manager === "apk" ? APK_INSTALL_VERB : "install";
  const names: string[] = [];
  let firstIndex = 0;
  let lastIndex = 0;
  let end = rest.length;
  let optionValues = 0;
  let depth = 0;
  let isInstall = false;

  for (const { 0: word, index } of rest.matchAll(WORD_RE)) {
    const wasOpen = depth > 0;
    const isOption = optionValues === 0 && word.startsWith("-");
    const isVerb = !isInstall && !isOption && optionValues === 0;

    if (
      (isVerb && word !== installVerb) ||
      (!wasOpen && LIST_END_RES.some((regex) => regex.test(word)))
    ) {
      end = index;
      break;
    }

    depth = openSubstitutions(word, depth);

    if (optionValues > 0) {
      optionValues -= 1;
    } else if (isOption) {
      optionValues = packageOptionWidth(manager, word) - 1;
    } else if (isVerb) {
      isInstall = true;
    } else if (!wasOpen && !SUBSTITUTION_START_RE.test(word)) {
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
//
// `$PACKAGES` has no known place among the names, but `$PHP-cli` stands before
// `$PHP-fpm`.
const isSorted = (names: string[]): boolean => {
  const lastNames = new Map<string, string>();

  return names.every((name) => {
    const prefix = LEADING_EXPANSION_RE.exec(name)?.[0] ?? "";
    const last = lastNames.get(prefix);

    lastNames.set(prefix, name);

    return last === undefined || last <= name;
  });
};

const hasUnsortedMultilineList = (raw: string): boolean => {
  const commands = raw
    .replaceAll(COMMENT_LINE_RE, "")
    .split(UNCONTINUED_NEWLINE_RE);

  for (const command of commands) {
    let listEnd = 0;

    for (const { 0: name, index } of command.matchAll(PACKAGE_MANAGER_RE)) {
      // A manager among the words of a list is read once, which keeps the scan
      // linear.
      if (index >= listEnd) {
        const start = index + name.length;
        const list = readPackageList(name, command.slice(start));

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
      if (inst.instruction === "RUN" && hasUnsortedMultilineList(inst.raw)) {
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

    return diagnostics;
  },
  defaultSeverity: "info",
  help: "Sort multi-line package installation lists (e.g. apk/apt package lists) alphabetically.",
  key: "docker-doctor/sort-multiline-args",
  message: "Sort multi-line arguments alphanumerically",
};

const USERADD_COMMAND_RE = /^(?:.*\/)?useradd$/u;
const SHORT_OPTION_CLUSTER_RE = /^-[^-]/u;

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
