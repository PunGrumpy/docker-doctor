import { baseName } from "./run-commands";
import { YARN_VALUE_FLAGS } from "./yarn-args";

type NodeManager = "bun" | "npm" | "pnpm" | "yarn";

export interface NodeCommand {
  /** The directory the manager works in, when an option names one. */
  dir?: string;
  manager: NodeManager;
  /** The words behind the verb that are no options, such as package names. */
  operands: string[];
  /** The options, each with its value behind a `=`. */
  options: string[];
  /** What the manager does. An alias such as `i` stands as `install`. */
  verb: string;
}

// The settings of npm that take a value (docs.npmjs.com/cli/using-npm/config).
// Every other option of npm is a switch.
const NPM_VALUE_SETTINGS = [
  "access",
  "also",
  "audit-level",
  "auth-type",
  "before",
  "ca",
  "cache",
  "cafile",
  "call",
  "cert",
  "cidr",
  "cpu",
  "depth",
  "editor",
  "fetch-retries",
  "fetch-retry-factor",
  "fetch-retry-maxtimeout",
  "fetch-retry-mintimeout",
  "fetch-timeout",
  "git",
  "globalconfig",
  "https-proxy",
  "include",
  "install-strategy",
  "key",
  "libc",
  "local-address",
  "location",
  "lockfile-version",
  "loglevel",
  "logs-dir",
  "logs-max",
  "maxsockets",
  "node-options",
  "noproxy",
  "omit",
  "only",
  "os",
  "otp",
  "prefix",
  "proxy",
  "registry",
  "save-prefix",
  "scope",
  "script-shell",
  "tag",
  "umask",
  "user-agent",
  "userconfig",
  "workspace",
].map((name) => `--${name}`);

const PNPM_VALUE_OPTIONS = [
  "--child-concurrency",
  "--cpu",
  "--dir",
  "--filter",
  "--filter-prod",
  "--libc",
  "--lockfile-dir",
  "--loglevel",
  "--modules-dir",
  "--network-concurrency",
  "--node-linker",
  "--os",
  "--package-import-method",
  "--registry",
  "--reporter",
  "--store-dir",
  "--virtual-store-dir",
  "--workspace-concurrency",
];

const BUN_VALUE_OPTIONS = [
  "--backend",
  "--ca",
  "--cache-dir",
  "--cafile",
  "--concurrent-scripts",
  "--config",
  "--cpu",
  "--cwd",
  "--filter",
  "--linker",
  "--network-concurrency",
  "--omit",
  "--os",
  "--registry",
];

interface ManagerSyntax {
  /** The option that names the directory to work in. */
  dirOption: string;
  /** Short options that take a value, with their long names. */
  shortValueOptions: ReadonlyMap<string, string>;
  valueOptions: ReadonlySet<string>;
  verbs: ReadonlyMap<string, string>;
}

const verbAliases = (
  aliases: Record<string, string[]>
): ReadonlyMap<string, string> =>
  new Map(
    Object.entries(aliases).flatMap(([verb, names]) =>
      names.map((name) => [name, verb] as const)
    )
  );

const MANAGERS: Record<NodeManager, ManagerSyntax> = {
  bun: {
    dirOption: "--cwd",
    shortValueOptions: new Map([["-c", "--config"]]),
    valueOptions: new Set(BUN_VALUE_OPTIONS),
    verbs: verbAliases({ install: ["i"] }),
  },
  npm: {
    dirOption: "--prefix",
    shortValueOptions: new Map([
      ["-C", "--prefix"],
      ["-L", "--location"],
      ["-c", "--call"],
      ["-w", "--workspace"],
    ]),
    valueOptions: new Set(NPM_VALUE_SETTINGS),
    // The aliases of npm's lib/utils/cmd-list.js. `install-test` installs too.
    verbs: verbAliases({
      ci: [
        "cit",
        "clean-install",
        "clean-install-test",
        "ic",
        "install-ci-test",
        "install-clean",
        "isntall-clean",
        "sit",
      ],
      config: ["c"],
      install: [
        "add",
        "i",
        "in",
        "ins",
        "inst",
        "insta",
        "instal",
        "install-test",
        "isnt",
        "isnta",
        "isntal",
        "isntall",
        "it",
      ],
      run: ["rum", "run-script", "urn"],
    }),
  },
  pnpm: {
    dirOption: "--dir",
    shortValueOptions: new Map([
      ["-C", "--dir"],
      ["-F", "--filter"],
    ]),
    valueOptions: new Set(PNPM_VALUE_OPTIONS),
    verbs: verbAliases({ install: ["i"], run: ["run-script"] }),
  },
  yarn: {
    dirOption: "--cwd",
    shortValueOptions: new Map(),
    valueOptions: YARN_VALUE_FLAGS,
    verbs: new Map(),
  },
};

const isNodeManager = (name: string): name is NodeManager =>
  Object.hasOwn(MANAGERS, name);

const INFO_OPTIONS = new Set(["--help", "--version", "-h", "-v"]);
const SWITCH_VALUES = new Set(["false", "true"]);

// `--prod true` and `--prod=true` are `--prod`.
const withValue = (option: string, value: string): string =>
  value === "true" ? option : `${option}=${value}`;

/** Reads a command of npm, Yarn, pnpm or Bun. A bare `yarn` installs. */
export const readNodeCommand = (words: string[]): NodeCommand | undefined => {
  const manager = baseName(words[0] ?? "");

  if (!isNodeManager(manager)) {
    return undefined;
  }

  const syntax = MANAGERS[manager];
  const options: string[] = [];
  const operands: string[] = [];
  let index = 1;

  while (index < words.length && words[index] !== "--") {
    const word = words[index];
    const next = words[index + 1];
    const equalsAt = word.indexOf("=");
    const option = syntax.shortValueOptions.get(word) ?? word;

    const takesNext =
      next !== undefined &&
      (syntax.valueOptions.has(option) || SWITCH_VALUES.has(next));

    if (!word.startsWith("-")) {
      operands.push(word);
    } else if (equalsAt !== -1) {
      options.push(
        withValue(word.slice(0, equalsAt), word.slice(equalsAt + 1))
      );
    } else if (takesNext) {
      options.push(withValue(option, next));
      index += 1;
    } else {
      options.push(option);
    }

    index += 1;
  }

  operands.push(...words.slice(index + 1));

  if (options.some((option) => INFO_OPTIONS.has(option))) {
    return undefined;
  }

  const [verb = manager === "yarn" ? "install" : "", ...rest] = operands;

  return verb === ""
    ? undefined
    : {
        dir: options
          .findLast((option) => option.startsWith(`${syntax.dirOption}=`))
          ?.slice(syntax.dirOption.length + 1),
        manager,
        operands: rest,
        options,
        verb: syntax.verbs.get(verb) ?? verb,
      };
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

/**
 * Whether the command installs what the project lists. A word behind the verb, as
 * in `npm install express`, names packages.
 */
export const installsNodeProject = (
  command: NodeCommand | undefined
): boolean =>
  command !== undefined &&
  INSTALL_VERBS.has(command.verb) &&
  command.operands.length === 0 &&
  !command.options.some((option) => NO_PROJECT_INSTALL_OPTIONS.has(option));
