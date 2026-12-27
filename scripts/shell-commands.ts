/** Reads which npm packages the commands of a script install or run. */
import { readNodeCommand } from "../packages/core/src/parsers/node-packages";
import { runCommandWords } from "../packages/core/src/parsers/run-commands";

const withoutTimeout = (words: string[]): string[] =>
  words[0] === "timeout"
    ? words.slice(words.findIndex((word) => /^\d/u.test(word)) + 1)
    : words;

/**
 * The words of each command that a script runs, without `NAME=value`, `env` or
 * `sudo` in front. A comment, a heredoc and the text of an `echo` are no commands.
 */
export const commandsOf = (script: string): string[][] =>
  runCommandWords({
    args: JSON.stringify(["bash", "-c", script]),
    instruction: "RUN",
    line: 1,
    raw: "",
  })
    // The first one is the bash that runs the script.
    .slice(1)
    .map(withoutTimeout)
    .filter((words) => words.length > 0);

/** Packages whose command has another name. */
export const COMMANDS = new Map([
  ["@changesets/cli", "changeset"],
  ["@remotion/cli", "remotion"],
  ["typescript", "tsc"],
]);

const PACKAGE_OF_COMMAND = new Map(
  [...COMMANDS].map(([name, command]) => [command, name])
);

/** The package that brings a command. */
export const packageOf = (command: string): string =>
  PACKAGE_OF_COMMAND.get(command) ?? command;

const RUNNERS = new Set(["bunx", "npx", "pnpx"]);

const RUN_VERBS = new Map([
  ["bun", new Set(["x"])],
  ["npm", new Set(["exec", "x"])],
  ["pnpm", new Set(["dlx"])],
  ["yarn", new Set(["dlx"])],
]);

const PACKAGE_OPTIONS = new Set(["--package", "-p"]);

const VALUE_OPTIONS = new Set([
  ...PACKAGE_OPTIONS,
  "--cache",
  "--call",
  "--cwd",
  "--dir",
  "--filter",
  "--loglevel",
  "--node-options",
  "--prefix",
  "--registry",
  "--script-shell",
  "--userconfig",
  "--workspace",
  "-C",
  "-c",
  "-w",
]);

const operandAt = (words: string[], start: number): number => {
  const index = words.findIndex(
    (word, at) =>
      at >= start &&
      !word.startsWith("-") &&
      (at === start || !VALUE_OPTIONS.has(words[at - 1]))
  );

  return index === -1 ? words.length : index;
};

/** Where the words for `npx`, `bun x` or the like start, or -1. */
const runnerArguments = (words: string[]): number => {
  if (RUNNERS.has(words[0])) {
    return 1;
  }

  const verb = operandAt(words, 1);

  return RUN_VERBS.get(words[0])?.has(words[verb]) === true ? verb + 1 : -1;
};

/**
 * The packages that `npx` or the like runs, as `name@version`. With `--package`
 * the first word names a command of that package.
 */
export const packagesRunBy = (words: string[]): string[] => {
  const start = runnerArguments(words);

  if (start === -1) {
    return [];
  }

  const operand = operandAt(words, start);

  const named = words.slice(start, operand).flatMap((word, index) => {
    if (word.startsWith("--package=")) {
      return [word.slice("--package=".length)];
    }

    return PACKAGE_OPTIONS.has(word) ? [words[start + index + 1]] : [];
  });

  return named.length > 0 ? named : words.slice(operand, operand + 1);
};

/** The packages that `npm install` or the like names. */
export const packagesInstalledBy = (words: string[]): string[] => {
  const { operands = [], verb } = readNodeCommand(words) ?? {};

  if (verb === "global" && operands[0] === "add") {
    return operands.slice(1);
  }

  return verb === "add" || verb === "install" ? operands : [];
};

const EXACT_VERSION_RE = /.@\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/iu;

/** Whether `name@version` can only ever mean one version. */
export const isExact = (spec: string): boolean => EXACT_VERSION_RE.test(spec);

/** Whether npm reads the word as a folder or a file and not as a package. */
export const isPath = (spec: string): boolean =>
  /^(?:[./~]|file:)/u.test(spec) || /^[^:]*\.tgz$/u.test(spec);
