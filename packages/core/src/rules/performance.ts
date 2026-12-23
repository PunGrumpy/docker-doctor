import { parseCopyArgs } from "../parsers/add-args";
import { parseExecForm } from "../parsers/exec-form";
import { runCommandWords } from "../parsers/run-commands";
import { stripRunFlags } from "../parsers/run-flags";
import { maskQuotedText } from "../parsers/shell-quotes";
import { isDefaultYarnInstall } from "../parsers/yarn-args";
import type {
  Diagnostic,
  DockerfileInstruction,
  DockerfileRule,
} from "../types/index";
import { createDiagnostic } from "./create-diagnostic";

const BUILD_SCRIPT_RE = /(?:npm\s+run|yarn|bun\s+run|cargo)\s+build/u;

const COPY_ALL_SOURCES = new Set([".", "", "*", "src"]);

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

const LEADING_INSTALLERS = ["pip3", "npm", "yarn", "go", "bundle"];

const PIP_INSTALL_RE = /pip\s+install(?<pipArgs>.*)/isu;
const NO_DEPS_FLAGS = new Set(["--no-deps", "--no-dependencies"]);
const SHELL_SEPARATOR_RE = /&&|\|\||[;|]/gu;
const WHITESPACE_RE = /\s+/u;
const WHITESPACE_RUNS_RE = /\s+/gu;
const QUOTE_RE = /["']/gu;
const LEADING_DOT_SLASH_RE = /^\.\//u;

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

// What can stand in front of a command.
const LEAD = String.raw`(?:[\s!(){}]|(?:if|then|elif|else)\b)*`;

const PRINTERS = new Set(["echo", "printf"]);

// A command that only prints. `printf -v` keeps its text in a variable, so the
// first word of a `printf` has to start like a text.
const PRINTING_RE = new RegExp(
  `^${LEAD}(?:echo(?![^\\s()])|printf\\s+(?:--\\s|"[^"$-]|'[^'-]|[%A-Za-z]))`,
  "u"
);

// What may stand beside an `echo`. `for`, and `set` with words, can give a name
// to a `$`, so they are not known.
const SILENT_RE = new RegExp(
  `^${LEAD}(?:$|(?::|\\[\\[?|exit|false|fi|test|true)(?![^\\s()])|set(?:\\s+[-+](?:[Ea-z]*o\\s+)?[Ea-z]+)*[\\s)]*$)`,
  "u"
);

// The characters that end no command and no text in any shell. PowerShell takes
// a curly quote for a straight one, and `^` escapes a quote in cmd.exe.
const PLAIN = String.raw`[^\r\n"$&'();<>\\^\x60{|}\u2018-\u201e]`;

// `$_` and `$BASH_COMMAND` hold the text of a command. zsh keeps what `=~` finds
// in `$match`, and a `$` from there can open a substitution.
const NAME = String.raw`(?!(?:_|match|MATCH)\b|BASH_|ZSH_)\w+`;

// The name goes to its end. A pattern that may end it earlier can read the rest
// as text, and then its time doubles with each variable. In zsh a `[` or a
// modifier such as `:s/a/b/` behind it takes a part of the value, which can be
// such a `$` too.
const VARIABLE = String.raw`\$(?:${NAME}(?![\w[]|:[A-Za-z&])|[!#$*?@-](?![([])|\{${NAME}(?::?[+?-]${PLAIN}*)?\})`;

const QUOTED = [
  String.raw`"(?:[^\r\n"$\\\x60\u201c-\u201e]|\\[^\r\n"$\x60\u201c-\u201e]|${VARIABLE})*"`,
  String.raw`'(?:[^\r\n"$&'\\^\x60|\u2018-\u201e]|\\[^\r\n"$&'^\x60|\u2018-\u201e]|"[^\r\n"$&'\\^\x60|\u2018-\u201e]*")*'`,
];

// PowerShell and cmd.exe end a text at `\"`, so what stands between two of them
// has to be plain.
const UNQUOTED = String.raw`(?:${PLAIN}|\\${PLAIN}|${VARIABLE})*`;
const ESCAPED_QUOTES = `"(?:${UNQUOTED}\\\\"${UNQUOTED}\\\\")+${UNQUOTED}"`;

// stderr or a device. The text in a file such as `/dev/shm/install.sh` may run
// later.
const REDIRECT = String.raw`>(?:&[12]|>?\s*/dev/(?:null|stderr|stdout|tty))(?![^\s;&|)])`;

// The parts of a script that every shell splits into the same commands. A
// substitution, a pipe, a function or a `\` outside quotes is no such part.
const PART_RE = new RegExp(
  [
    `${PLAIN}+`,
    VARIABLE,
    ...QUOTED,
    ESCAPED_QUOTES,
    REDIRECT,
    String.raw`(?:&&|\|\||;)${LEAD}`,
    String.raw`\)`,
  ].join("|"),
  "uy"
);

// On Node a text of 20 million characters overflows the stack of the pattern.
const MAX_PRINTED_LENGTH = 10_000;

// Whether a script consists of known parts. The `;` makes its start look like
// that of any other command.
const isPlainScript = (script: string): boolean => {
  const text = `;${script}`;
  let at = 0;

  while (at < text.length) {
    PART_RE.lastIndex = at;

    if (!PART_RE.test(text)) {
      return false;
    }

    at = PART_RE.lastIndex;
  }

  return true;
};

// Whether nothing in a script can run a text that it prints. `[[ _ -eq 1 ]]` and
// `printf %n` evaluate a text, so none may hold a substitution or build one.
const onlyPrints = (script: string, commands: readonly string[]): boolean =>
  script.length <= MAX_PRINTED_LENGTH &&
  commands.every(
    (command) => PRINTING_RE.test(command) || SILENT_RE.test(command)
  ) &&
  isPlainScript(script);

// The commands of a RUN, split at `&&`, `||`, `;` and `|` outside quotes. One
// that only prints is left out, because `echo "run npm install first"`
// installs nothing. A heredoc keeps all, because `args` joins its lines and the
// next command may follow an `echo` there.
const shellCommands = ({
  args,
  heredocHeader,
}: DockerfileInstruction): string[] => {
  const script = stripRunFlags(args);

  if (PRINTERS.has(parseExecForm(script)?.[0] ?? "")) {
    return [];
  }

  const masked = maskQuotedText(script);
  const commands: string[] = [];
  let start = 0;

  for (const match of masked.matchAll(SHELL_SEPARATOR_RE)) {
    commands.push(script.slice(start, match.index));
    start = match.index + match[0].length;
  }

  commands.push(script.slice(start));

  return heredocHeader === undefined && onlyPrints(script, commands)
    ? commands.filter((command) => !PRINTING_RE.test(command))
    : commands;
};

const startsWithInstall = (words: string[]): boolean =>
  (words[0] === "yarn" && isDefaultYarnInstall(words.slice(1))) ||
  LEADING_INSTALL_RE.test(words.join(" "));

// Two words of a command can stand any run of blanks apart.
const singleSpaced = (command: string): string =>
  command.replaceAll(WHITESPACE_RUNS_RE, " ");

const matchedInstallCommands = (command: string): string[] => {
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

const pip3InstallWords = ([command, verb, ...pipArgs]: string[]):
  | string[]
  | undefined =>
  command === "pip3" && verb === "install" ? pipArgs : undefined;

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

// Whether the RUN is a pip install of something other than pip's own tooling.
// Only that fills the cached layer a later `pip install .` reuses: an upgrade
// of pip installs no dependency, and `npm ci` caches nothing for Python.
const installsPipDependencies = (inst: DockerfileInstruction): boolean =>
  shellCommands(inst).some(
    (command) =>
      PIP_INSTALL_RE.test(command) &&
      !installsOnlyPipTooling(pipInstallWords(command))
  ) ||
  runCommandWords(inst, ["pip3"])
    .map(pip3InstallWords)
    .some((words) => words !== undefined && !installsOnlyPipTooling(words));

const contextSources = (inst: DockerfileInstruction): string[] => {
  const { flags, operands } = parseCopyArgs(inst.heredocHeader ?? inst.args);

  if (flags.some((flag) => flag.startsWith("--from="))) {
    return [];
  }

  return operands.slice(0, -1).filter((src) => !src.startsWith("<<"));
};

// A COPY or ADD of the whole build context or of `src/`. A manifest under
// `src/` is not the source: copying it first is the order the rule asks for.
const copiesAllSource = (inst: DockerfileInstruction): boolean =>
  contextSources(inst).some((src) => {
    const normalized = src.replace(LEADING_DOT_SLASH_RE, "");

    return (
      src !== "" &&
      (COPY_ALL_SOURCES.has(normalized) ||
        (normalized.startsWith("src/") && !isDependencyManifest(normalized)))
    );
  });

// Whether the RUN downloads packages that the copy before it makes the build
// fetch again.
const refetchesPackages = (
  inst: DockerfileInstruction,
  dependenciesInstalled: boolean
): boolean =>
  shellCommands(inst).some(
    (command) =>
      matchedInstallCommands(command).length > 0 &&
      !installsOnlyTheProject(pipInstallWords(command), dependenciesInstalled)
  ) ||
  runCommandWords(inst, LEADING_INSTALLERS).some(
    (words) =>
      startsWithInstall(words) &&
      !installsOnlyTheProject(pip3InstallWords(words), dependenciesInstalled)
  );

const BUILD_TOOLS = new Set(["make", "cmake"]);

const isShellForm = (inst: DockerfileInstruction): boolean =>
  inst.heredocHeader !== undefined || parseExecForm(inst.args) === null;

// A build script or a build tool command, whose toolchain a single-stage
// image would ship. `apk add make` installs the tool and builds nothing. An
// exec-form make has never been reported, so that stays as it was.
const runsBuild = (inst: DockerfileInstruction): boolean =>
  shellCommands(inst).some((command) => BUILD_SCRIPT_RE.test(command)) ||
  runCommandWords(inst, [...BUILD_TOOLS, "go"]).some(
    ([command, verb]) =>
      (command === "go" && verb === "build") ||
      (BUILD_TOOLS.has(command) && isShellForm(inst))
  );

export const useMultiStage: DockerfileRule = {
  anchor: "file",
  category: "Performance",
  check(instructions, file) {
    const fromCount = instructions.filter(
      (inst) => inst.instruction === "FROM"
    ).length;

    if (fromCount === 1) {
      const hasBuildSteps = instructions.some(
        (inst) => inst.instruction === "RUN" && runsBuild(inst)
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
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];
    let copyAllLine = -1;
    let installedBeforeCopy = false;

    for (const inst of instructions) {
      if (inst.instruction === "FROM") {
        copyAllLine = -1;
        installedBeforeCopy = false;
      }

      const copiesSource =
        inst.instruction === "COPY" || inst.instruction === "ADD";

      if (copiesSource && copyAllLine === -1 && copiesAllSource(inst)) {
        copyAllLine = inst.line;
      }

      if (inst.instruction === "RUN") {
        if (copyAllLine === -1) {
          installedBeforeCopy ||= installsPipDependencies(inst);
        } else if (refetchesPackages(inst, installedBeforeCopy)) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `Running package installation command '${inst.heredocHeader ?? inst.args}' after copying application files (at line ${copyAllLine}). This invalidates the cache on any code changes.`,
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

export const minimizeLayers: DockerfileRule = {
  category: "Performance",
  check(instructions, file) {
    const diagnostics: Diagnostic[] = [];
    let consecutiveRunCount = 0;
    let firstRunLine = -1;

    for (const inst of instructions) {
      if (inst.instruction === "RUN") {
        if (consecutiveRunCount === 0) {
          firstRunLine = inst.line;
        }

        consecutiveRunCount += 1;
      } else {
        if (consecutiveRunCount > 2) {
          diagnostics.push(
            createDiagnostic(
              file,
              this.key,
              this.defaultSeverity,
              `Found ${consecutiveRunCount} consecutive RUN instructions starting at line ${firstRunLine}. Consider combining them into a single RUN layer.`,
              this.help,
              firstRunLine
            )
          );
        }

        consecutiveRunCount = 0;
      }
    }

    if (consecutiveRunCount > 2) {
      diagnostics.push(
        createDiagnostic(
          file,
          this.key,
          this.defaultSeverity,
          `Found ${consecutiveRunCount} consecutive RUN instructions starting at line ${firstRunLine}. Consider combining them into a single RUN layer.`,
          this.help,
          firstRunLine
        )
      );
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
    const hasCopyAll = instructions.some(
      (inst) =>
        (inst.instruction === "COPY" || inst.instruction === "ADD") &&
        contextSources(inst).some(
          (src) => src === "." || src === "./" || src === "*"
        )
    );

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
