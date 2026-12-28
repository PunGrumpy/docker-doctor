import { parseCopyArgs } from "../parsers/add-args";
import { collectStages, shippedStages } from "../parsers/build-stages";
import { readCommandTexts } from "../parsers/command-texts";
import type { CommandText } from "../parsers/command-texts";
import { parseExecForm } from "../parsers/exec-form";
import { installsNodeProject, readNodeCommand } from "../parsers/node-packages";
import { joinPaths } from "../parsers/posix-path";
import { findPosixRuns } from "../parsers/posix-runs";
import { onlyPrints } from "../parsers/printed-commands";
import {
  commandWords as wordsOfText,
  runCommandWords,
} from "../parsers/run-commands";
import { readShellScript } from "../parsers/shell-script";
import { splitShellWords } from "../parsers/shell-words";
import { visitWithVariables } from "../parsers/stage-variables";
import type { StageVariables } from "../parsers/stage-variables";
import { isDefaultYarnInstall } from "../parsers/yarn-args";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
} from "../types/index";
import { createCommandDiagnostic, createDiagnostic } from "./create-diagnostic";
import { quoteCommand } from "./quote-text";

// `npm run build-info` prints something about a build. A script such as
// `build:prod` or `build-storybook` is one.
const BUILD_NAME = String.raw`build(?!-(?:date|env|hash|id|info|meta|metadata|name|number|stamp|tag|time|version)(?![\w-]))`;

const BUILD_SCRIPT_RE = new RegExp(
  String.raw`(?:npm\s+run|yarn|bun\s+run|cargo)\s+${BUILD_NAME}`,
  "u"
);

const BUILD_NAME_RE = new RegExp(`^${BUILD_NAME}`, "u");

// Matched anywhere in a command, so `sh -c "npm ci"` counts.
const INSTALL_COMMANDS = [
  "npm install",
  "npm ci",
  "yarn install",
  "bun install",
  "pip install",
  "cargo fetch",
];

// Matched only as the first words of a command. As plain text, `npm i` is
// part of `npm init`.
const LEADING_INSTALL_RE =
  /^(?:pip3 install|npm i|go mod download|bundle install)(?: |$)/u;

const PIP_INSTALL_RE = /pip\s+install(?<pipArgs>.*)/isu;
const NO_DEPS_FLAGS = new Set(["--no-deps", "--no-dependencies"]);
const WHITESPACE_RE = /\s+/u;
const WHITESPACE_RUNS_RE = /\s+/gu;
const QUOTE_RE = /["']/gu;
const COMMAND_SUBSTITUTION_RE = /[<>$]\(|\u0060/u;

// The manifests and lockfiles that the install commands read. `pnpm install` is
// among those commands because it contains `npm install`.
const DEPENDENCY_MANIFESTS = new Set([
  "Cargo.lock",
  "Cargo.toml",
  "Gemfile",
  "Gemfile.lock",
  "bun.lock",
  "bun.lockb",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "pyproject.toml",
  "setup.cfg",
  "setup.py",
  "yarn.lock",
]);

// `go.` is what is left of `go.*` without its star.
const MANIFEST_PATTERN_RE =
  /^(?:package.*\.json|requirements.*\.txt|go\.(?:mod|sum|work(?:\.sum)?)?)$/u;

const TRAILING_STAR_RE = /\*$/u;

// Whether the last segment of a path names a manifest or lockfile. A trailing
// `*` marks a file that may be missing, as in `yarn.lock*`.
const isDependencyManifest = (src: string): boolean => {
  const name = src
    .slice(src.lastIndexOf("/") + 1)
    .replace(TRAILING_STAR_RE, "");

  return DEPENDENCY_MANIFESTS.has(name) || MANIFEST_PATTERN_RE.test(name);
};

// `pip`, `setuptools` and `wheel`, each with an optional version specifier.
const PIP_TOOLING_RE = /^(?:pip|setuptools|wheel)(?:[=<>!~]\S*)?$/iu;

// `.`, `..`, `./pkg`, `../pkg` and `/app`, each with optional `[extras]`.
const LOCAL_PATH_RE = /^(?:\.{1,2}(?:\[[^\]]*\])?|(?:\.{1,2})?\/\S*)$/u;

const HELP_OPTION_RE = /(?:^|\s)-(?:-help|-version|[hv])(?!\S)/u;
const HELP_OPTIONS = new Set(["--help", "-h"]);

const NPM_LIKE_INSTALL_RE =
  /^(?:npm (?:ci|i|install)|pnpm (?:i|install)|yarn install) /u;

const OTHER_INSTALL_RE =
  /^(?:bun (?:i|install)|bundle install|cargo fetch|go mod download|pip3? install) /u;

// Whether an install prints its help and installs nothing. `pip install --version`
// and `bun install --version` do install.
const printsHelp = (words: string[]): boolean => {
  const command = words.join(" ");
  const end = words.indexOf("--");
  const options = end === -1 ? words : words.slice(0, end);

  return (
    (NPM_LIKE_INSTALL_RE.test(command) &&
      readNodeCommand(words) === undefined) ||
    (OTHER_INSTALL_RE.test(command) &&
      options.some((word) => HELP_OPTIONS.has(word)))
  );
};

// A text that holds a second command may install with that one.
const isHelpText = (command: string): boolean =>
  HELP_OPTION_RE.test(command) &&
  readShellScript(command).events.length === 1 &&
  printsHelp(wordsOfText(command));

// A file is searched for the text of an install only, which an `npm i` in it does
// not have. So an `npm ci --help` beside it still counts.
const shellCommands = (
  inst: DockerfileInstruction,
  posixRuns: ReadonlySet<DockerfileInstruction>
): CommandText[] =>
  onlyPrints(inst)
    ? []
    : readCommandTexts(inst, posixRuns).filter(
        ({ isData, text }) => isData || !isHelpText(text)
      );

const skipsIndex = (words: string[]): boolean =>
  words.includes("--no-index") && words.includes("install");

// An install from a local store, which `pnpm fetch` or `pip wheel` has filled in a
// layer above the copy. A `$(…)` in it may run another command.
const isOffline = (words: string[]): boolean =>
  (words.includes("--offline") && readNodeCommand(words) !== undefined) ||
  skipsIndex(words);

const isOfflineText = ({ isData, text }: CommandText): boolean =>
  !COMMAND_SUBSTITUTION_RE.test(text) &&
  (isData ? skipsIndex : isOffline)(splitShellWords(text));

const startsWithInstall = (words: string[]): boolean =>
  installsNodeProject(readNodeCommand(words)) ||
  (words[0] === "yarn" && isDefaultYarnInstall(words.slice(1))) ||
  LEADING_INSTALL_RE.test(words.join(" "));

// Two words of a command can stand any run of blanks apart.
const singleSpaced = (command: string): string =>
  command.replaceAll(WHITESPACE_RUNS_RE, " ");

// A word of each of the `INSTALL_COMMANDS`. A file in a heredoc can hold thousands of
// lines with none.
const INSTALL_WORD_RE = /ci|fetch|install/iu;

const matchedInstallCommands = (command: string): string[] => {
  if (!INSTALL_WORD_RE.test(command)) {
    return [];
  }

  const lowered = singleSpaced(command).toLowerCase();

  return INSTALL_COMMANDS.filter((install) => lowered.includes(install));
};

// `-r ./requirements.txt` looks like a local path but lists packages to download.
const isRequirementsOption = (word: string): boolean =>
  word === "--requirement" ||
  word.startsWith("--requirement=") ||
  (word.startsWith("-r") && !word.startsWith("--"));

// The words after `pip install`, or undefined when the command is not a
// plain `pip install` (it also runs another install command).
const pipInstallWords = (command: string): string[] | undefined => {
  const pipArgs = PIP_INSTALL_RE.exec(command)?.groups?.pipArgs;

  if (pipArgs === undefined || matchedInstallCommands(command).length !== 1) {
    return undefined;
  }

  return pipArgs.split(WHITESPACE_RE).filter(Boolean);
};

const pip3InstallWords = (words: string[]): string[] | undefined =>
  words[0] === "pip3" && words[1] === "install" && !printsHelp(words)
    ? words.slice(2)
    : undefined;

const pipTargets = (words: string[]): string[] =>
  words.flatMap((word) =>
    word.startsWith("-") ? [] : [word.replace(QUOTE_RE, "")]
  );

// `pip install .` and `pip install -e ".[dev]"` install the project that was
// just copied, so they cannot move above the copy. They fetch nothing new
// when the dependencies were installed earlier or the command skips them
// with `--no-deps`. Any other target (a package, a URL, `-r file`) is a
// download that can move.
const installsOnlyTheProject = (
  words: string[] | undefined,
  dependenciesInstalled: boolean
): boolean => {
  if (words === undefined) {
    return false;
  }

  const targets = pipTargets(words);

  const targetsOnlyLocalPaths =
    targets.length > 0 &&
    targets.every((target) => LOCAL_PATH_RE.test(target)) &&
    !words.some(isRequirementsOption);

  return (
    targetsOnlyLocalPaths &&
    (dependenciesInstalled || words.some((word) => NO_DEPS_FLAGS.has(word)))
  );
};

// `pip install --upgrade pip` and the like install no project dependency.
const installsOnlyPipTooling = (words: string[] | undefined): boolean => {
  if (words === undefined) {
    return false;
  }

  const targets = pipTargets(words);

  return (
    targets.length > 0 &&
    targets.every((target) => PIP_TOOLING_RE.test(target)) &&
    !words.some(isRequirementsOption)
  );
};

const SYSTEM_PROGRAM_RE = /^\/(?:usr\/(?:local\/)?)?s?bin\/(?<name>[^/]+)$/u;

// The words of a command, with `make` for `/usr/bin/make`. A program in any other
// folder is one of the project, whatever its name.
const withoutSystemPath = ([program = "", ...words]: string[]): string[] => [
  SYSTEM_PROGRAM_RE.exec(program)?.groups?.name ?? program,
  ...words,
];

const commandWords = (inst: DockerfileInstruction): string[][] =>
  runCommandWords(inst).map(withoutSystemPath);

// A `#` behind a blank that no shell splits at, such as a no-break space.
const ODD_HASH_RE = /[^\S \t\n]#/gu;

// The RUN with a comment from such a `#` on, unless it stands in quotes.
const withoutOddTails = (
  inst: DockerfileInstruction
): DockerfileInstruction => ({
  ...inst,
  args: inst.args.replaceAll(ODD_HASH_RE, " #"),
  heredocHeader: inst.heredocHeader?.replaceAll(ODD_HASH_RE, " #"),
  raw: inst.raw.replaceAll(ODD_HASH_RE, " #"),
});

// Whether the RUN is a pip install of something other than pip's own tooling.
// Only that fills the cached layer a later `pip install .` reuses: an upgrade
// of pip installs no dependency, and `npm ci` caches nothing for Python. A `pip3`
// behind an odd `#` counts as none: nobody knows what it installed, and it would
// silence the install behind the copy. `pip3Paths` has the one with its path.
const installsPipDependencies = (
  inst: DockerfileInstruction,
  posixRuns: ReadonlySet<DockerfileInstruction>
): boolean =>
  shellCommands(inst, posixRuns).some(
    ({ text }) =>
      PIP_INSTALL_RE.test(text) &&
      !installsOnlyPipTooling(pipInstallWords(text))
  ) ||
  runCommandWords(withoutOddTails(inst))
    .map(pip3InstallWords)
    .some((words) => words !== undefined && !installsOnlyPipTooling(words));

const PIP_RE = /^pip3?$/u;

// Whether the RUN installs a list of packages and all that they need.
const installsRequirements = (inst: DockerfileInstruction): boolean =>
  commandWords(withoutOddTails(inst)).some(
    ([program = "", verb, ...words]) =>
      PIP_RE.test(program) &&
      verb === "install" &&
      words.some(isRequirementsOption) &&
      !words.some((word) => NO_DEPS_FLAGS.has(word))
  );

// Each `pip3` with a system path, such as `/usr/bin/pip3`, that installs packages
// and all that they need.
const pip3Paths = (inst: DockerfileInstruction): string[] =>
  runCommandWords(withoutOddTails(inst)).flatMap(([program = "", ...rest]) => {
    const words =
      program === "pip3"
        ? undefined
        : pip3InstallWords(withoutSystemPath([program, ...rest]));

    const installsAll =
      words !== undefined &&
      !installsOnlyPipTooling(words) &&
      !words.some((word) => NO_DEPS_FLAGS.has(word));

    return installsAll ? [program] : [];
  });

/** What pip installed in the layers above the copy. */
interface EarlierInstalls {
  hasPackages: boolean;
  /** Whether a list of packages and all that they need is in place. */
  hasRequirements: boolean;
  /**
   * The paths of each `pip3` that installed something. `/usr/local/bin/pip3` can
   * belong to another Python than the `pip3` behind the copy.
   */
  pip3Paths: ReadonlySet<string>;
}

const NO_INSTALLS: EarlierInstalls = {
  hasPackages: false,
  hasRequirements: false,
  pip3Paths: new Set(),
};

const withInstallsOf = (
  installs: EarlierInstalls,
  inst: DockerfileInstruction,
  posixRuns: ReadonlySet<DockerfileInstruction>
): EarlierInstalls => ({
  hasPackages: installs.hasPackages || installsPipDependencies(inst, posixRuns),
  hasRequirements: installs.hasRequirements || installsRequirements(inst),
  pip3Paths: new Set([...installs.pip3Paths, ...pip3Paths(inst)]),
});

// The paths that a COPY or an ADD takes out of the build context, as BuildKit
// reads them: from the root of the context, whatever `./`, `/` or `../` stands in
// front. The whole context is ``. A variable has the value of a plain build.
const contextSources = (
  inst: DockerfileInstruction,
  variables: StageVariables
): string[] => {
  const { flags, operands } = parseCopyArgs(inst.heredocHeader ?? inst.args);

  if (flags.some((flag) => flag.startsWith("--from="))) {
    return [];
  }

  return operands.slice(0, -1).flatMap((source) => {
    const src = variables.expand(source);

    return src === "" || src.startsWith("<<")
      ? []
      : [joinPaths("/", src).slice(1)];
  });
};

const isCopy = ({ instruction }: DockerfileInstruction): boolean =>
  instruction === "COPY" || instruction === "ADD";

const WHOLE_CONTEXT = new Set(["", "*"]);

// A COPY or ADD of the whole build context or of `src/`. A manifest under
// `src/` is not the source: copying it first is the order the rule asks for.
const isApplicationSource = (src: string): boolean =>
  WHOLE_CONTEXT.has(src) ||
  src === "src" ||
  (src.startsWith("src/") && !isDependencyManifest(src));

// The COPYs and ADDs that take such a path out of the build context.
const copiesOf = (
  instructions: DockerfileInstruction[],
  isWanted: (src: string) => boolean
): ReadonlySet<DockerfileInstruction> => {
  const copies = new Set<DockerfileInstruction>();

  visitWithVariables(instructions, (inst, variables) => {
    if (isCopy(inst) && contextSources(inst, variables).some(isWanted)) {
      copies.add(inst);
    }
  });

  return copies;
};

// Whether the RUN downloads packages that the copy before it makes the build
// fetch again.
const refetchesPackages = (
  inst: DockerfileInstruction,
  posixRuns: ReadonlySet<DockerfileInstruction>,
  installs: EarlierInstalls
): boolean =>
  // An earlier install may have left out the dependencies, as `--no-deps` does, so
  // only one of a list of packages silences a command that has a comment.
  shellCommands(inst, posixRuns).some(
    (command) =>
      matchedInstallCommands(command.text).length > 0 &&
      !isOfflineText(command) &&
      !installsOnlyTheProject(
        pipInstallWords(command.text),
        installs.hasRequirements ||
          (installs.hasPackages && !command.hasComment)
      )
  ) ||
  runCommandWords(inst).some((command) => {
    const words = withoutSystemPath(command);

    return (
      startsWithInstall(words) &&
      !printsHelp(words) &&
      !isOffline(words) &&
      !installsOnlyTheProject(
        pip3InstallWords(words),
        installs.hasRequirements ||
          installs.hasPackages ||
          installs.pip3Paths.has(command[0])
      )
    );
  });

const BUILD_TOOLS = new Set(["make", "cmake"]);

const isShellForm = (inst: DockerfileInstruction): boolean =>
  inst.heredocHeader !== undefined || parseExecForm(inst.args) === null;

const SCRIPT_VERB_MANAGERS = new Set(["pnpm", "yarn"]);

// `npm --silent run build`, and `pnpm build`, where the script is the verb.
const runsBuildScript = (words: string[]): boolean => {
  const command = readNodeCommand(words);

  if (command === undefined) {
    return false;
  }

  const { manager, operands, verb } = command;

  if (verb === "run") {
    return BUILD_NAME_RE.test(operands[0] ?? "");
  }

  return SCRIPT_VERB_MANAGERS.has(manager) && BUILD_NAME_RE.test(verb);
};

const BUILD_TOOL_INFO_OPTIONS = new Set(["--help", "--version", "-h", "-v"]);

const runsBuildTool = ([command, ...args]: string[]): boolean =>
  (command === "go" && args[0] === "build") ||
  (BUILD_TOOLS.has(command) &&
    !args.some((arg) => BUILD_TOOL_INFO_OPTIONS.has(arg)));

// A build script or a build tool command, whose toolchain a single-stage
// image would ship. `apk add make` installs the tool and builds nothing. An
// exec-form make has never been reported, so that stays as it was.
const runsBuild = (
  inst: DockerfileInstruction,
  posixRuns: ReadonlySet<DockerfileInstruction>
): boolean =>
  shellCommands(inst, posixRuns).some(({ text }) =>
    BUILD_SCRIPT_RE.test(text)
  ) ||
  commandWords(inst).some(
    (words) =>
      runsBuildScript(words) ||
      (runsBuildTool(words) && (words[0] === "go" || isShellForm(inst)))
  );

export const useMultiStage: DockerfileRule = {
  anchor: "file",
  category: "Performance",
  check(instructions, file) {
    const fromCount = instructions.filter(
      (inst) => inst.instruction === "FROM"
    ).length;

    if (fromCount === 1) {
      const posixRuns = findPosixRuns(instructions);

      const hasBuildSteps = instructions.some(
        (inst) => inst.instruction === "RUN" && runsBuild(inst, posixRuns)
      );

      if (hasBuildSteps) {
        return [
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            "Only one build stage (FROM) was detected, but build instructions were found. Multi-stage builds can significantly reduce final image size.",
            this.help,
            (instructions.find((inst) => inst.instruction === "FROM")?.line ??
              0) ||
              1
          ),
        ];
      }
    }

    return [];
  },
  defaultSeverity: "info",
  help: "Use multi-stage builds (multiple FROM statements) to separate build dependencies from the runtime image and reduce size.",
  key: "docker-doctor/use-multi-stage",
  message: "Use multi-stage builds",
};

export const orderLayers: DockerfileRule = {
  category: "Performance",
  check(instructions, file, context) {
    const diagnostics: Diagnostic[] = [];
    const posixRuns = findPosixRuns(instructions);
    const sourceCopies = copiesOf(instructions, isApplicationSource);
    let copyAllLine = -1;
    let installs = NO_INSTALLS;

    for (const inst of instructions) {
      if (inst.instruction === "FROM") {
        copyAllLine = -1;
        installs = NO_INSTALLS;
      }

      if (copyAllLine === -1 && sourceCopies.has(inst)) {
        copyAllLine = inst.line;
      }

      if (inst.instruction === "RUN") {
        if (copyAllLine === -1) {
          installs = withInstallsOf(installs, inst, posixRuns);
        } else if (refetchesPackages(inst, posixRuns, installs)) {
          const place =
            context?.hidesLines === true ? "" : ` (at line ${copyAllLine})`;

          diagnostics.push(
            createCommandDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              {
                after: ` after copying application files${place}. This invalidates the cache on any code changes.`,
                before: "Running package installation command",
                command: quoteCommand(inst.heredocHeader ?? inst.args),
              },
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
  help: "Copy dependency definition files (like package.json, lockfiles) and run install commands BEFORE copying the rest of the application source code.",
  key: "docker-doctor/order-layers",
  message: "Order layers to maximize build cache utility",
};

// The line and the length of each row of RUNs with nothing between them.
const consecutiveRuns = (
  instructions: DockerfileInstruction[]
): { count: number; line: number }[] => {
  const rows: { count: number; line: number }[] = [];
  let isInRow = false;

  for (const { instruction, line } of instructions) {
    const row = rows.at(-1);

    if (instruction !== "RUN") {
      isInRow = false;
    } else if (isInRow && row !== undefined) {
      row.count += 1;
    } else {
      rows.push({ count: 1, line });
      isInRow = true;
    }
  }

  return rows;
};

export const minimizeLayers: DockerfileRule = {
  category: "Performance",
  check(instructions, file, context) {
    const stages = collectStages(instructions);

    // A fragment with no FROM has no stage to discard.
    const shipped =
      stages.length === 0
        ? [instructions]
        : shippedStages(stages).map((stage) => stage.instructions);

    const diagnostics: Diagnostic[] = [];

    for (const { count, line } of shipped.flatMap(consecutiveRuns)) {
      if (count > 2) {
        const place =
          context?.hidesLines === true ? "" : ` starting at line ${line}`;

        diagnostics.push(
          createDiagnostic(
            file,
            this.key,
            this.defaultSeverity,
            `Found ${count} consecutive RUN instructions${place}. Consider combining them into a single RUN layer.`,
            this.help,
            line
          )
        );
      }
    }

    return diagnostics;
  },
  defaultSeverity: "info",
  help: "Combine consecutive RUN instructions using `&&` and `\\` to reduce the total layer count and image size.",
  key: "docker-doctor/minimize-layers",
  message: "Minimize the number of image layers",
};

// Docker reads .dockerignore from the build-context root, which we cannot know
// statically. Accept the locations that cover real usage: next to the
// Dockerfile, at the scan root (the common monorepo-root build context), or
// BuildKit's per-Dockerfile `<Dockerfile>.dockerignore`, which it prefers
// when building with `-f`. Paths here are scan-root-relative and always
// "/"-separated.
const hasDockerignoreFor = (
  dockerfilePath: string,
  projectFiles: string[]
): boolean => {
  const lastSlash = dockerfilePath.lastIndexOf("/");
  const dir = lastSlash === -1 ? "" : dockerfilePath.slice(0, lastSlash);
  const adjacent = dir === "" ? ".dockerignore" : `${dir}/.dockerignore`;
  const perDockerfile = `${dockerfilePath}.dockerignore`;

  return projectFiles.some(
    (f) => f === adjacent || f === perDockerfile || f === ".dockerignore"
  );
};

export const useDockerignore: DockerfileRule = {
  anchor: "file",
  category: "Performance",
  check(instructions, file, context) {
    const hasCopyAll =
      copiesOf(instructions, (src) => WHOLE_CONTEXT.has(src)).size > 0;

    if (
      hasCopyAll &&
      context?.projectFiles &&
      !hasDockerignoreFor(file, context.projectFiles)
    ) {
      return [
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          "Using COPY/ADD with a wildcard or directory, but no .dockerignore file was found next to the Dockerfile or at the project root. This can copy local build folders and secrets.",
          this.help,
          1
        ),
      ];
    }

    return [];
  },
  defaultSeverity: "warning",
  help: "Put a .dockerignore file at the root of the build context, the directory you pass to docker build, or name it <Dockerfile name>.dockerignore beside the Dockerfile, such as docker/Dockerfile.dockerignore. A .dockerignore beside a Dockerfile in a subdirectory is read only when that subdirectory is the build context. List node_modules, logs and build output in it so they are not copied into the image.",
  key: "docker-doctor/use-dockerignore",
  message: "Add a .dockerignore file",
};

export const performanceRules = [
  useMultiStage,
  orderLayers,
  minimizeLayers,
  useDockerignore,
];
