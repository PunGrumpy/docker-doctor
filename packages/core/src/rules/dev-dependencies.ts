import path from "node:path";

import { collectStages } from "../parsers/build-stages";
import { readNodeCommand } from "../parsers/node-packages";
import type { NodeCommand } from "../parsers/node-packages";
import { baseName, readRunScript } from "../parsers/run-commands";
import type { RunCommand } from "../parsers/run-commands";
import { envAssignments, visitWithVariables } from "../parsers/stage-variables";
import type { StageVariables } from "../parsers/stage-variables";
import type { DockerfileInstruction } from "../types/index";

// What one source of npm configuration (the environment, the command line, .npmrc)
// says about devDependencies through `omit`, `include` and the deprecated
// `production`. An empty list and an unset `production` mean the source does
// not name that setting.
interface NpmDevSwitches {
  include: string[];
  omit: string[];
  production?: boolean;
}

const NO_NPM_SWITCHES: NpmDevSwitches = { include: [], omit: [] };

// npm reads any `npm_config_<name>` variable, whatever the case of the prefix
// (npm's config docs, "Environment Variables"). `production` is a deprecated
// alias for `--omit=dev`, `omit` lists the dependency types to leave out and
// `include` lists the ones to keep.
const NPM_CONFIG_WORD_RE =
  /^npm_config_(?<name>production|omit|include)=(?<value>.*)$/iu;

const withNpmConfig = (
  switches: NpmDevSwitches,
  name: string,
  value: string
): NpmDevSwitches => {
  switch (name.toLowerCase()) {
    case "omit": {
      return { ...switches, omit: [value] };
    }

    case "include": {
      return { ...switches, include: [value] };
    }

    default: {
      return { ...switches, production: value.toLowerCase() === "true" };
    }
  }
};

// Whether one source of npm configuration omits devDependencies, or undefined
// when it names none of the three settings. npm flattens each source on its
// own, so the highest source that names any of them decides alone. A command
// line `--omit=optional` replaces an environment `NPM_CONFIG_OMIT=dev`, a
// type listed in `include` is never omitted, and `production=false` includes
// dev (docs.npmjs.com/cli/using-npm/config, "include", "omit" and
// "production"; buildOmitList in npm's lib/definitions/definitions.js).
const sourceOmitsDev = ({
  include,
  omit,
  production,
}: NpmDevSwitches): boolean | undefined => {
  if (include.length === 0 && omit.length === 0 && production === undefined) {
    return undefined;
  }

  if (include.includes("dev") || production === false) {
    return false;
  }

  return omit.includes("dev") || production === true;
};

const ONLY_PRODUCTION_VALUES = new Set(["prod", "production"]);

// The install options that npm reads as `omit`, `include` and `production`.
// `--only=prod` is the legacy spelling of `--omit=dev`.
const npmCommandLineSwitches = (options: string[]): NpmDevSwitches => {
  const include: string[] = [];
  const omit: string[] = [];
  let production: boolean | undefined;

  for (const option of options) {
    const equals = option.indexOf("=");
    const name = equals === -1 ? option : option.slice(0, equals);
    const value = equals === -1 ? undefined : option.slice(equals + 1);

    if (name === "--omit" && value !== undefined) {
      omit.push(value);
    } else if (name === "--include" && value !== undefined) {
      include.push(value);
    } else if (name === "--production") {
      production = value?.toLowerCase() !== "false";
    } else if (name === "--only" && ONLY_PRODUCTION_VALUES.has(value ?? "")) {
      production = true;
    }
  }

  return { include, omit, production };
};

// What the managers read besides their options. `NODE_ENV` set to production
// makes npm and Yarn 1 skip devDependencies. npm's own `omit` setting, and its
// deprecated `production` alias, do the same for npm only. They reach npm as
// `npm_config_*` environment variables or through `npm config set`.
interface InstallSettings {
  nodeEnv: string | undefined;
  npmEnv: NpmDevSwitches;
  npmrc: NpmDevSwitches;
}

// The command line outranks the environment, which outranks a .npmrc file, and
// all of them outrank the default that `NODE_ENV=production` sets.
const npmOmitsDev = (options: string[], settings: InstallSettings): boolean =>
  sourceOmitsDev(npmCommandLineSwitches(options)) ??
  sourceOmitsDev(settings.npmEnv) ??
  sourceOmitsDev(settings.npmrc) ??
  settings.nodeEnv === "production";

// `-P` is pnpm's production flag and `-p` is bun's.
const PRODUCTION_FLAGS = new Set([
  "--omit=dev",
  "--only=prod",
  "--only=production",
  "--prod",
  "--production",
  "-P",
  "-p",
]);

const DEV_FLAGS = new Set(["--prod=false", "--production=false"]);

// Whether the command leaves devDependencies out. Bun and pnpm 10 and later
// ignore NODE_ENV. Yarn 2 and later ignore it too, but a Dockerfile rarely says
// which Yarn it runs, so `yarn` keeps the Yarn 1 behavior.
const omitsDev = (
  { manager, options }: NodeCommand,
  settings: InstallSettings
): boolean => {
  if (manager === "npm") {
    return npmOmitsDev(options, settings);
  }

  return (
    options.some((option) => PRODUCTION_FLAGS.has(option)) ||
    (manager === "yarn" &&
      settings.nodeEnv === "production" &&
      !options.some((option) => DEV_FLAGS.has(option)))
  );
};

const INSTALL_VERBS = new Set(["ci", "install"]);

// Options with which an install touches no node_modules of the project. `-g`
// installs a tool instead.
const NO_PROJECT_INSTALL_OPTIONS = new Set([
  "--dry-run",
  "--global",
  "--location=global",
  "--lockfile-only",
  "--mode=update-lockfile",
  "--package-lock-only",
  "-g",
]);

// What a command does to the devDependencies of a project: an install brings
// them in, an install without them or a prune takes them out. A positional word
// (`npm install express`) names packages, and a bare `npm prune` only removes
// packages that the project does not list.
const devDependencyChange = (
  command: NodeCommand,
  settings: InstallSettings
): "in" | "out" | undefined => {
  const { manager, operands, options, verb } = command;

  if (options.some((option) => NO_PROJECT_INSTALL_OPTIONS.has(option))) {
    return undefined;
  }

  if (manager === "yarn" && verb === "workspaces") {
    return operands[0] === "focus" && omitsDev(command, settings)
      ? "out"
      : undefined;
  }

  if (operands.length > 0) {
    return undefined;
  }

  if (INSTALL_VERBS.has(verb)) {
    return omitsDev(command, settings) ? "out" : "in";
  }

  return verb === "prune" && omitsDev(command, settings) ? "out" : undefined;
};

const withNpmWords = (
  switches: NpmDevSwitches,
  words: string[],
  variables: StageVariables
): NpmDevSwitches => {
  let result = switches;

  for (const word of words) {
    const setting = NPM_CONFIG_WORD_RE.exec(word)?.groups;

    if (setting !== undefined) {
      result = withNpmConfig(
        result,
        setting.name,
        variables.expand(setting.value)
      );
    }
  }

  return result;
};

const NODE_ENV_PREFIX = "NODE_ENV=";

const withAssignments = (
  settings: InstallSettings,
  words: string[],
  variables: StageVariables
): InstallSettings => {
  const nodeEnv = words
    .findLast((word) => word.startsWith(NODE_ENV_PREFIX))
    ?.slice(NODE_ENV_PREFIX.length);

  return {
    ...settings,
    nodeEnv:
      nodeEnv === undefined ? settings.nodeEnv : variables.expand(nodeEnv),
    npmEnv: withNpmWords(settings.npmEnv, words, variables),
  };
};

// `npm config set omit dev`, `npm config set omit=dev` and `npm set omit dev`.
const npmConfigWords = ({ manager, operands, verb }: NodeCommand): string[] => {
  const settings = verb === "config" ? operands.slice(1) : operands;
  const isSet = verb === "set" || (verb === "config" && operands[0] === "set");

  if (manager !== "npm" || !isSet) {
    return [];
  }

  const [name = "", value] = settings;

  return name.includes("=") || value === undefined
    ? settings.map((setting) => `npm_config_${setting}`)
    : [`npm_config_${name}=${value}`];
};

const NODE_MODULES = "node_modules";
const TRAILING_GLOB_RE = /\/?\*$/u;
const RECURSIVE_OPTION_RE = /^-(?:[a-z]*r|-recursive$)/iu;

// No real path is this long. A hostile RUN can go one directory deeper with each
// of its commands.
const MAX_PATH_LENGTH = 1024;
const UNKNOWN_DIRECTORY = "$PWD";

// A directory as the RUN names it: `.` is the WORKDIR.
const inDirectory = (directory: string, to: string): string => {
  const joined = path.posix.isAbsolute(to)
    ? path.posix.normalize(to)
    : path.posix.join(directory, to);

  if (joined.length > MAX_PATH_LENGTH) {
    return UNKNOWN_DIRECTORY;
  }

  return joined.length > 1 && joined.endsWith("/")
    ? joined.slice(0, -1)
    : joined;
};

const UNKNOWN_PATH_RE = /[$*?]/u;

// `/app` may be the WORKDIR, and a variable may hold any path.
const maySame = (left: string, right: string): boolean =>
  left === right ||
  path.posix.isAbsolute(left) !== path.posix.isAbsolute(right) ||
  UNKNOWN_PATH_RE.test(left + right);

const VARIABLE_RE = /\$\{?(?<name>\w+)/gu;

const namesVariable = (text: string, names: ReadonlySet<string>): boolean =>
  [...text.matchAll(VARIABLE_RE)].some(({ groups }) =>
    names.has(groups?.name ?? "")
  );

const holds = (parent: string, directory: string): boolean =>
  parent === directory ||
  directory.startsWith(parent === "/" ? parent : `${parent}/`) ||
  (parent === "." && !path.posix.isAbsolute(directory));

// Whether the command may delete the node_modules of a directory. A deletion
// that only names another path, such as `/tmp/*`, does not count.
const mayRemoveModules = (
  words: string[],
  cwd: string,
  directory: string
): boolean => {
  const program = baseName(words[0] ?? "");

  if (program === "find") {
    return (
      words.some((word) => baseName(word) === NODE_MODULES) &&
      words.some((word) => word === "-delete" || baseName(word) === "rm")
    );
  }

  if (
    program !== "rm" ||
    !words.some((word) => RECURSIVE_OPTION_RE.test(word))
  ) {
    return false;
  }

  const paths = words.slice(1).filter((word) => !word.startsWith("-"));

  // `find … | xargs rm -rf` names no path.
  return (
    paths.length === 0 ||
    paths.some((word) => {
      const removed = inDirectory(
        cwd,
        word.replace(TRAILING_GLOB_RE, "") || (word === "*" ? "." : "/")
      );

      return baseName(removed) === NODE_MODULES
        ? maySame(path.posix.dirname(removed), directory)
        : holds(removed, directory);
    })
  );
};

// A RUN that installs in more directories than this has no other command read
// for each of them, so a hostile one stays cheap.
const MAX_DIRECTORIES = 100;

interface Branches {
  /** What the branches that ended have installed. */
  ended: string[];
  /** The number of the first install behind the `if`. */
  start: number;
}

// The directories with devDependencies in their node_modules.
class InstalledDirectories {
  readonly #branches: Branches[] = [];
  // Each directory with the number of its install.
  readonly #numbers = new Map<string, number>();
  #hasRemoved = false;
  #next = 0;

  get hasRemoved(): boolean {
    return this.#hasRemoved;
  }

  get isEmpty(): boolean {
    return (
      this.#numbers.size === 0 &&
      this.#branches.every(({ ended }) => ended.length === 0)
    );
  }

  add(directory: string): void {
    this.#numbers.set(directory, this.#next);
    this.#next += 1;
  }

  remove(isGone: (directory: string) => boolean): void {
    if (this.#numbers.size <= MAX_DIRECTORIES) {
      for (const directory of this.#numbers.keys()) {
        if (isGone(directory)) {
          this.#numbers.delete(directory);
          this.#hasRemoved = true;
        }
      }
    }
  }

  startBranches(): void {
    this.#branches.push({ ended: [], start: this.#next });
  }

  // A command in the `else` removes nothing that the `then` installed.
  startNextBranch(): void {
    const branches = this.#branches.at(-1);

    if (branches !== undefined && this.#numbers.size <= MAX_DIRECTORIES) {
      for (const [directory, number] of this.#numbers) {
        if (number >= branches.start) {
          this.#numbers.delete(directory);
          branches.ended.push(directory);
        }
      }
    }
  }

  endBranches(): void {
    for (const directory of this.#branches.pop()?.ended ?? []) {
      this.add(directory);
    }
  }
}

interface ShellState {
  cwd: string;
  previous: string;
  settings: InstallSettings;
}

const changedDirectory = (
  state: ShellState,
  [program, ...args]: string[]
): ShellState => {
  const to = args.find((word) => !word.startsWith("-") || word === "-") ?? "~";
  const isBack = program === "popd" || to === "-";

  return {
    ...state,
    cwd: isBack ? state.previous : inDirectory(state.cwd, to),
    previous: state.cwd,
  };
};

interface InstallResult {
  /** Whether devDependencies are left in the layer. */
  leavesDev: boolean;
  npmrc: NpmDevSwitches;
}

const DIRECTORY_COMMANDS = new Set(["cd", "popd", "pushd"]);

const readInstalls = (
  inst: DockerfileInstruction,
  settings: InstallSettings,
  variables: StageVariables
): InstallResult => {
  const { events, hasFunction } = readRunScript(inst);
  const installed = new InstalledDirectories();
  const loopVariables = new Set<string>();
  // One state for each open shell. A subshell keeps its changes to itself.
  const outer: ShellState[] = [];
  let state: ShellState = { cwd: ".", previous: ".", settings };
  let { npmrc } = settings;

  const readCommand = ({ assignments, words }: RunCommand): void => {
    const command = readNodeCommand(words);

    if (words[0] === "for") {
      loopVariables.add(words[1]);
    } else if (DIRECTORY_COMMANDS.has(words[0])) {
      state = changedDirectory(state, words);
    } else if (words[0] === "export") {
      state = {
        ...state,
        settings: withAssignments(state.settings, words.slice(1), variables),
      };
    } else if (command === undefined) {
      installed.remove((directory) =>
        mayRemoveModules(words, state.cwd, directory)
      );
    } else {
      const directory = inDirectory(state.cwd, command.dir ?? ".");

      const change = devDependencyChange(command, {
        ...withAssignments(state.settings, assignments, variables),
        npmrc,
      });

      npmrc = withNpmWords(npmrc, npmConfigWords(command), variables);

      if (change === "in") {
        installed.add(directory);
      } else if (change === "out") {
        // A prune in `/app` may be one in the WORKDIR. An install there is taken
        // for another project, and one behind a loop reaches its last directory.
        const isInLoop = namesVariable(directory, loopVariables);

        installed.remove((other) =>
          command.verb === "prune"
            ? maySame(directory, other)
            : directory === other && !isInLoop
        );
      }
    }
  };

  for (const event of events) {
    if (event.kind === "command") {
      readCommand(event);
    } else if (event.kind === "open" || event.kind === "shell") {
      outer.push(state);
    } else if (event.kind === "close") {
      state = outer.pop() ?? state;
    } else if (event.kind === "branch-start") {
      installed.startBranches();
    } else if (event.kind === "branch") {
      installed.startNextBranch();
    } else if (event.kind === "branch-end") {
      installed.endBranches();
    }
  }

  // Nothing here knows the order in which functions run.
  return {
    leavesDev: !installed.isEmpty && !(hasFunction && installed.hasRemoved),
    npmrc,
  };
};

type StageSettings = Omit<InstallSettings, "nodeEnv">;

/** The RUNs that leave the devDependencies of a Node.js project in their layer. */
export const devDependencyRuns = (
  instructions: DockerfileInstruction[]
): ReadonlySet<DockerfileInstruction> => {
  const runs = new Set<DockerfileInstruction>();
  const parents = collectStages(instructions).map(({ parent }) => parent);

  const noSettings: StageSettings = {
    npmEnv: NO_NPM_SWITCHES,
    npmrc: NO_NPM_SWITCHES,
  };

  // A stage built FROM another one inherits its ENV and its files.
  const stageSettings: StageSettings[] = [];

  visitWithVariables(instructions, (inst, variables, stage) => {
    const settings =
      stageSettings[stage] ?? stageSettings[parents[stage]] ?? noSettings;

    if (inst.instruction === "ENV") {
      stageSettings[stage] = {
        ...settings,
        npmEnv: withNpmWords(
          settings.npmEnv,
          envAssignments(inst.args),
          variables
        ),
      };
    } else if (inst.instruction === "RUN") {
      const { leavesDev, npmrc } = readInstalls(
        inst,
        { ...settings, nodeEnv: variables.get("NODE_ENV") },
        variables
      );

      stageSettings[stage] = { ...settings, npmrc };

      if (leavesDev) {
        runs.add(inst);
      }
    } else {
      stageSettings[stage] = settings;
    }
  });

  return runs;
};
