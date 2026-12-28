/** Reads which npm packages the commands of a script install or run. */
import { readNodeCommand } from "../packages/core/src/parsers/node-packages";
import {
  baseName,
  optionWordCount,
  readRunScript,
} from "../packages/core/src/parsers/run-commands";
import type { RunCommand } from "../packages/core/src/parsers/run-commands";

const EXACT_VERSION_RE =
  /.@=?v?\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?:\+[\da-z.-]+)?$/iu;

/** Whether `name@version` can only ever mean one version. */
export const isExact = (spec: string): boolean => EXACT_VERSION_RE.test(spec);

/** Whether npm reads the word as a folder or a file and not as a package. */
export const isPath = (spec: string): boolean =>
  /^(?:[./~]|file:)/u.test(spec) || /^[^:]*\.tgz$/u.test(spec);

const TIMEOUT_VALUE_OPTIONS = new Set(["-k", "-s", "--kill-after", "--signal"]);

/** The command that `timeout` or `nohup` runs. */
const launchedBy = (words: string[]): string[] | undefined => {
  const program = baseName(words[0] ?? "");

  if (program !== "timeout" && program !== "nohup") {
    return undefined;
  }

  let index = 1;

  while (words[index]?.startsWith("-") && words[index] !== "--") {
    index += optionWordCount(words[index], TIMEOUT_VALUE_OPTIONS);
  }

  index += words[index] === "--" ? 1 : 0;

  // The first operand of `timeout` is the duration.
  return words.slice(program === "timeout" ? index + 1 : index);
};

type ScriptEvent = ReturnType<typeof readRunScript>["events"][number];

const readCommand = (argv: string[]) =>
  readRunScript({
    args: JSON.stringify(argv),
    instruction: "RUN",
    line: 1,
    raw: "",
  });

const unwrap = (words: string[]): string[][] => {
  const launched = launchedBy(words);

  if (launched === undefined) {
    return words.length > 0 ? [words] : [];
  }

  return launched.length > 0
    ? readCommand(launched).commands.flatMap((command) => unwrap(command.words))
    : [];
};

/** The values that a variable can have. `undefined` is one that is not known. */
export type Variables = Map<string, (string | undefined)[]>;

interface Setting {
  isInSubshell: boolean;
  name: string;
  /** Nothing when it is not known. */
  value?: string;
}

const SETTERS = new Set(["declare", "export", "local", "readonly", "typeset"]);
const SETTING_RE = /^(?<name>[A-Za-z_]\w*)(?<add>\+?)=(?<value>.*)$/su;

// `npm pack` prints the name of the file that it writes. With the name of a
// package it takes that one from npm, so the file is as loose as the name.
const packedFile = (words: string[]): string | undefined => {
  // The reader of the rules takes the folder of this option for a package.
  const known = words.filter(
    (_, index) => words[index - 1] !== "--pack-destination"
  );

  const { operands = [], verb } = readNodeCommand(known) ?? {};

  if (words[0] !== "npm" || verb !== "pack") {
    return undefined;
  }

  return operands.every((spec) => isExact(spec) || isPath(spec))
    ? "./packed.tgz"
    : operands.join(" ");
};

const settingsOf = ({
  assignments,
  isInSubshell,
  words,
}: RunCommand): Setting[] => {
  const [program = "", ...rest] = words;

  if (program === "for" && rest[1] === "in") {
    const [name] = rest;

    return rest.slice(2).map((value) => ({ isInSubshell, name, value }));
  }

  if (program === "read" || program === "unset") {
    return rest.map((name) => ({ isInSubshell, name }));
  }

  // In `V=1 npx foo@$V` the shell reads `$V` before it sets it.
  const set = words.length === 0 ? assignments : words.slice(0, 1);

  return (SETTERS.has(program) ? rest : set).flatMap((word) => {
    const { add, name, value } = SETTING_RE.exec(word)?.groups ?? {};

    return name === undefined
      ? []
      : [{ isInSubshell, name, value: add === "" ? value : undefined }];
  });
};

// Writes the name of the file where `$(npm pack)` stood. The reader leaves `$()`
// there, and puts the commands inside it right before the command around it.
const withPackedFiles = (events: ScriptEvent[]): RunCommand[] => {
  const open: string[][][] = [[]];
  let closed: string[][] = [];

  return events.flatMap((event) => {
    if (event.kind === "open" || event.kind === "shell") {
      open.push([]);
    } else if (event.kind === "close") {
      closed = open.pop() ?? [];
      open.at(-1)?.push(...closed);
    } else if (event.kind === "command") {
      const packed = closed.map(packedFile).find((file) => file !== undefined);

      const fill = (word: string): string =>
        packed === undefined ? word : word.replace("$()", () => packed);

      closed = [];
      open.at(-1)?.push(event.words);

      return [
        {
          ...event,
          assignments: event.assignments.map(fill),
          words: event.words.map(fill),
        },
      ];
    }

    return [];
  });
};

export interface ScriptCommand {
  variables: Variables;
  words: string[];
}

/**
 * Each command that a script runs, without `NAME=value`, `env`, `sudo`,
 * `timeout` or `nohup` in front, and what its variables can hold. A comment, a
 * heredoc and the text of an `echo` are no commands.
 */
export const readCommands = (
  script: string,
  env: Record<string, string> = {}
): ScriptCommand[] => {
  // The first one is the bash that runs the script.
  const [, ...commands] = withPackedFiles(
    readCommand(["bash", "-c", script]).events
  );

  const settings: Setting[] = [];

  return commands.flatMap((command) => {
    const variables: Variables = new Map(
      Object.entries(env).map(([name, value]) => [name, [value]])
    );

    for (const { isInSubshell, name, value } of settings) {
      if (!isInSubshell || command.isInSubshell) {
        variables.set(name, [...(variables.get(name) ?? []), value]);
      }
    }

    settings.push(...settingsOf(command));

    return unwrap(command.words).map((words) => ({ variables, words }));
  });
};

/** The words of each command that a script runs. */
export const commandsOf = (script: string): string[][] =>
  readCommands(script).map(({ words }) => words);

const VARIABLE_RE = /\$(?:(?<bare>\w+)|\{(?<braced>\w+)\})/u;

interface Expansion {
  texts: string[];
  /** The variables whose value is not known. */
  unknown: string[];
}

/** What a word can be when its variables are replaced. */
export const expand = (
  word: string,
  variables: Variables,
  owner = ""
): Expansion => {
  const found = VARIABLE_RE.exec(word);

  if (found === null) {
    const name = /\$\{(?<name>\w+)/u.exec(word)?.groups?.name ?? owner;

    return word.includes("$")
      ? { texts: [], unknown: [name] }
      : { texts: [word], unknown: [] };
  }

  const name = found.groups?.bare ?? found.groups?.braced ?? "";
  // Without the variable itself, `A=$A` ends.
  const others = new Map([...variables].filter(([other]) => other !== name));

  const values = (variables.get(name) ?? [undefined]).map((value) =>
    value === undefined
      ? { texts: [], unknown: [name] }
      : expand(value, others, name)
  );

  const words = values
    .flatMap(({ texts }) => texts)
    .map((text) =>
      expand(
        word.replaceAll(found[0], () => text),
        variables
      )
    );

  const all = [...values, ...words];

  return {
    texts: words.flatMap(({ texts }) => texts),
    unknown: [...new Set(all.flatMap(({ unknown }) => unknown))],
  };
};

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

/** The words of a package manager without `corepack` or a folder in front. */
export const managerWords = (words: string[]): string[] => {
  const [program = "", ...rest] = words;
  const name = baseName(program);

  if (name === "corepack" && rest.length > 0) {
    return managerWords(rest);
  }

  return RUNNERS.has(name) || RUN_VERBS.has(name) ? [name, ...rest] : words;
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
export const packagesRunBy = (command: string[]): string[] => {
  const words = managerWords(command);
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

/** Whether `npx` or the like runs an installed package or fails. */
export const neverFetches = (command: string[]): boolean => {
  const words = managerWords(command);
  const start = runnerArguments(words);

  return (
    start !== -1 &&
    words
      .slice(start, operandAt(words, start))
      .some((word) => word === "--no" || word === "--no-install")
  );
};

/** The packages that `npm install`, `npm create` or the like names. */
export const packagesInstalledBy = (command: string[]): string[] => {
  const words = managerWords(command);
  const { operands = [], verb } = readNodeCommand(words) ?? {};

  if (verb === "global" && operands[0] === "add") {
    return operands.slice(1);
  }

  // The words after the first one go to the package.
  if (words[0] === "npm" && verb === "create") {
    return operands.slice(0, 1);
  }

  return verb === "add" || verb === "install" ? operands : [];
};
