/** Checks the commands in the shell blocks of the docs. */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import { findRule, parseCompose } from "../packages/core/src/index";
import {
  composeField,
  isComposeMapping,
} from "../packages/core/src/parsers/compose-value";
import type { ShellEvent } from "../packages/core/src/parsers/shell-script";
import { readShellScript } from "../packages/core/src/parsers/shell-script";
import { describeUnknownCommand } from "../packages/docker-doctor/src/unknown-command";
import type { CliCommand, CliOption } from "./cli-facts";
import { CLI_COMMANDS } from "./cli-facts";
import type { Fence, Snippet } from "./docs-text";
import { readRepoFile, ROOT } from "./docs-text";

const SHELL_LANGS = new Set(["bash", "console", "sh", "shell", "zsh"]);

export const isShell = ({ lang }: Fence): boolean => SHELL_LANGS.has(lang);

// `<path to scan>` stands for a word of the reader. To a shell it is two
// redirections. `<<EOF>file` is no such word.
const PLACEHOLDER_RE = /(?<!<)<[^\s<>&(](?:[^<>\n]*[^\s<>])?>/gu;
const PROMPT_RE = /^\s*\$ /u;

/** The typed lines of a terminal session, without what the commands printed. */
const typedLines = (code: string): string[] => {
  const lines = code.split("\n");

  if (!lines.some((line) => PROMPT_RE.test(line))) {
    return lines;
  }

  let isTyped = false;

  return lines.map((line, index) => {
    const continues = isTyped && lines[index - 1]?.endsWith("\\");
    isTyped = PROMPT_RE.test(line) || continues;

    return isTyped ? line.replace(PROMPT_RE, "") : "";
  });
};

/** Whether the reader or a shell fills in a part of the word. */
const isOpenWord = (word: string): boolean => /[$*…{]|^\[/u.test(word);

const PREFIX_RE = /^\w+=/u;

const withoutPrefix = (words: readonly string[]): readonly string[] =>
  words.slice(words.findIndex((word) => !PREFIX_RE.test(word)));

const PACKAGE_RE = /^@docker-doctor\/cli(?:@.*)?$/u;

const CLI = "docker-doctor";

/** The arguments of docker-doctor, when it is the program of the command. */
const cliArguments = (
  command: readonly string[]
): readonly string[] | undefined => {
  const [program, ...rest] = withoutPrefix(command);

  if (program === CLI) {
    return rest;
  }

  if (program === "bun" && rest[0] === "packages/docker-doctor/src/cli.ts") {
    return rest.slice(1);
  }

  if (program !== "npx" && program !== "bunx") {
    return undefined;
  }

  const start = rest.findIndex(
    (word, index) =>
      !word.startsWith("-") &&
      !["-p", "--package"].includes(rest[index - 1] ?? "")
  );

  const name = rest[start] ?? "";

  return name === CLI || PACKAGE_RE.test(name)
    ? rest.slice(start + 1)
    : undefined;
};

interface Flag {
  readonly hasValue: boolean;
  readonly name: string;
}

/** The flags in one word, as Commander reads `--name=value`, `-vs` and `-cfile`. */
const splitFlags = (word: string, options: readonly CliOption[]): Flag[] => {
  if (word.startsWith("--")) {
    return [
      { hasValue: word.includes("="), name: word.split("=", 1)[0] ?? "" },
    ];
  }

  const flags: Flag[] = [];

  for (let index = 1; index < word.length; index += 1) {
    const name = `-${word[index]}`;
    const option = options.find(({ short }) => short === name);
    const hasRest = index < word.length - 1;

    if (option !== undefined && option.value !== "none") {
      return [...flags, { hasValue: hasRest, name }];
    }

    flags.push({ hasValue: false, name });
  }

  return flags;
};

const NO_COMMAND: CliCommand = { options: [], subcommands: [] };

const refuse = (command: string, what: string): string =>
  [CLI, command, what].filter((part) => part !== "").join(" ");

interface FlagWord {
  readonly problems: readonly string[];
  /** What the last flag of the word takes from the words behind it. */
  readonly takes: CliOption["value"];
}

const readFlags = (word: string, command: string): FlagWord => {
  const { options } = CLI_COMMANDS.get(command) ?? NO_COMMAND;
  const flags = splitFlags(word, options);

  const known = flags.map(({ name }) =>
    options.find(({ long, short }) => long === name || short === name)
  );

  return {
    problems: flags.flatMap(({ name }, index) =>
      known[index] === undefined && !isOpenWord(name)
        ? [refuse(command, `has no flag ${name}`)]
        : []
    ),
    takes:
      flags.at(-1)?.hasValue === true
        ? "none"
        : (known.at(-1)?.value ?? "none"),
  };
};

const checkSubcommand = (word: string, command: string): string[] => {
  const { subcommands } = CLI_COMMANDS.get(command) ?? NO_COMMAND;

  // The scan takes a folder, so there only the CLI can tell a wrong command.
  const isUnknown =
    command === ""
      ? describeUnknownCommand(word, subcommands) !== null
      : subcommands.length > 0;

  return isUnknown && !isOpenWord(word)
    ? [refuse(command, `has no command "${word}"`)]
    : [];
};

/** The rules that docker-doctor does not have. */
const checkRules = (words: readonly string[]): string[] =>
  words.flatMap((word) =>
    word.startsWith("docker-doctor/") &&
    !isOpenWord(word) &&
    findRule(word) === undefined
      ? [`"${word}" is not a rule`]
      : []
  );

/** The flags, the subcommand and the rules that docker-doctor does not have. */
const checkArguments = (words: readonly string[]): string[] => {
  const problems = checkRules(words);
  let command = "";
  let takes: CliOption["value"] = "none";
  let isCommandNext = true;

  for (const word of words) {
    if (word === "--") {
      break;
    }

    if (takes === "one") {
      takes = "none";
    } else if (/^--?\w/u.test(word)) {
      const flags = readFlags(word, command);
      problems.push(...flags.problems);
      ({ takes } = flags);
    } else if (takes === "none" && isCommandNext) {
      const isSubcommand =
        CLI_COMMANDS.get(command)?.subcommands.includes(word);

      if (isSubcommand === true) {
        command = `${command} ${word}`.trim();
      } else {
        problems.push(...checkSubcommand(word, command));
        isCommandNext = false;
      }
    }
  }

  return problems;
};

const readScripts = (folder: string): ReadonlySet<string> => {
  const file = `${folder}/package.json`;

  const scripts = composeField(
    parseCompose(readRepoFile(file), file),
    "scripts"
  );

  return new Set(isComposeMapping(scripts) ? Object.keys(scripts) : []);
};

const WORKSPACES = ["apps", "kits", "packages"].flatMap((parent) =>
  readdirSync(path.join(ROOT, parent)).map((name) => `${parent}/${name}`)
);

/** The scripts of each package of this repository, by its folder. */
const SCRIPTS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [".", ...WORKSPACES].flatMap((folder) =>
    existsSync(path.join(ROOT, folder, "package.json"))
      ? [[folder, readScripts(folder)] as const]
      : []
  )
);

/**
 * The packages a command can run in. A block that has no `cd` leaves that to the
 * text around it, so it can be any of them. Outside the repository it is none.
 */
type Place = readonly string[];

const ANYWHERE: Place = [...SCRIPTS.keys()];

const move = (from: Place, target = "~"): Place => {
  const [start = "", ...more] = from;

  if (start === "" || /^[-/~]/u.test(target)) {
    return [];
  }

  const folder = path.posix.join(more.length > 0 ? "." : start, target, ".");

  return SCRIPTS.has(folder) ? [folder] : [];
};

const QUIET_FLAGS = new Set(["--bun", "--silent", "-b"]);

interface ScriptRun {
  readonly name: string;
  readonly place: Place;
}

/** The script that `bun run` names, unless a flag says it runs otherwise. */
const readScriptRun = (
  words: readonly string[],
  from: Place
): ScriptRun | undefined => {
  let place = from;
  let isFolder = false;

  for (const word of words.slice(2)) {
    if (isFolder) {
      place = move(place, word);
      isFolder = false;
    } else if (word === "--cwd") {
      isFolder = true;
    } else if (word.startsWith("--cwd=")) {
      place = move(place, word.slice("--cwd=".length));
    } else if (!QUIET_FLAGS.has(word)) {
      return /^\w[\w:-]*$/u.test(word) ? { name: word, place } : undefined;
    }
  }

  return undefined;
};

const checkScript = ({ name, place }: ScriptRun): string[] => {
  // `bun run` also runs a program that a package installs.
  const isKnown =
    place.some((folder) => SCRIPTS.get(folder)?.has(name) === true) ||
    [".", ...place].some((folder) =>
      existsSync(path.join(ROOT, folder, "node_modules/.bin", name))
    );

  const where =
    place.length > 1 ? "any package.json" : `${place[0]}/package.json`;

  return isKnown || place.length === 0
    ? []
    : [`there is no script "${name}" in ${where}`];
};

interface Problem {
  readonly text: string;
  readonly words: readonly string[];
}

/** What bun would refuse to run, command by command. */
const checkScripts = (events: readonly ShellEvent[]): Problem[] => {
  const outer: Place[] = [];
  const problems: Problem[] = [];
  let place = ANYWHERE;

  for (const event of events) {
    if (event.kind === "open") {
      outer.push(place);
    } else if (event.kind === "close") {
      place = outer.pop() ?? place;
    } else if (event.kind === "command") {
      const words = withoutPrefix(event.words);

      if (words[0] === "cd") {
        place = move(place, words[1]);
      } else if (words[0] === "bun" && words[1] === "run") {
        const run = readScriptRun(words, place);

        problems.push(
          ...(run === undefined ? [] : checkScript(run)).map((text) => ({
            text,
            words: event.words,
          }))
        );
      }
    }
  }

  return problems;
};

/**
 * The index of the line on which a command starts: the first one that has most
 * of its words, together with the lines that a `\\` joins to it.
 */
const lineOf = (words: readonly string[], lines: readonly string[]): number => {
  let best = { count: 0, index: 0 };
  let joined: ReadonlySet<string> = new Set();

  for (const [index, line] of [...lines.entries()].toReversed()) {
    const goesOn = line.endsWith("\\");
    const own = words.filter((word) => line.includes(word));
    const all = new Set(goesOn ? [...own, ...joined] : own);
    const addsNothing = goesOn && all.size === joined.size;

    if (all.size >= best.count && !addsNothing) {
      best = { count: all.size, index };
    }

    joined = all;
  }

  return best.index;
};

/** This repository's own pages. Elsewhere `bun run` is about the reader's. */
const isMaintainerPage = (file: string): boolean =>
  /^(?:\.github|kits|packages\/videos)\//u.test(file);

export const checkShell = (fence: Fence, file: string): Snippet[] => {
  const lines = typedLines(fence.text);

  const { events } = readShellScript(
    lines.join("\n").replaceAll(PLACEHOLDER_RE, "$$placeholder")
  );

  const problems = [
    ...events.flatMap((event) =>
      event.kind === "command"
        ? checkArguments(cliArguments(event.words) ?? []).map((text) => ({
            text,
            words: event.words,
          }))
        : []
    ),
    ...(isMaintainerPage(file) ? checkScripts(events) : []),
  ];

  return problems.map(({ text, words }) => ({
    line: fence.line + lineOf(words, lines),
    text,
  }));
};
