/** Finds the commands in the docs, and checks the ones that run docker-doctor. */
import { findRuleByName, parseCompose } from "../packages/core/src/index";
import type { ComposeValue } from "../packages/core/src/index";
import {
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../packages/core/src/parsers/compose-value";
import { readShellScript } from "../packages/core/src/parsers/shell-script";
import { getSkillAgentTypes } from "../packages/docker-doctor/src/agents/skill-install";
import { describeUnknownCommand } from "../packages/docker-doctor/src/unknown-command";
import type { CliCommand, CliOption } from "./cli-facts";
import { CLI_COMMANDS } from "./cli-facts";
import type { DocParts, Fence, Snippet } from "./docs-text";

export interface Command {
  readonly line: number;
  readonly words: readonly string[];
}

const SHELL_LANGS = new Set(["bash", "console", "sh", "shell", "zsh"]);

// `<rule>` stands for a word of the reader. To a shell it is two redirections.
const PLACEHOLDER_RE = /<(?<name>[^\s<>]+)>/gu;
const EXPRESSION_RE = /\$\{\{.*?\}\}/gu;

/** Whether the reader or a shell fills in a word. */
const isOpenWord = (word: string): boolean => /[$‹*…]|^\[/u.test(word);

const readCommands = (script: string): string[][] =>
  readShellScript(
    script
      .replaceAll(PLACEHOLDER_RE, "‹$<name>›")
      .replaceAll(EXPRESSION_RE, "$$expression")
  ).events.flatMap((event) => (event.kind === "command" ? [event.words] : []));

const PROMPT_RE = /^\s*\$ /u;

/** The typed lines of a terminal session, without what the commands printed. */
const typedLines = (code: string): string => {
  const lines = code.split("\n");

  if (!lines.some((line) => PROMPT_RE.test(line))) {
    return code;
  }

  let isTyped = false;

  return lines
    .map((line, index) => {
      const continues = isTyped && lines[index - 1]?.endsWith("\\");
      isTyped = PROMPT_RE.test(line) || continues;

      return isTyped ? line.replace(PROMPT_RE, "") : "";
    })
    .join("\n");
};

// The keys that hold a script in GitHub Actions, GitLab CI and pre-commit.
const SCRIPT_KEYS = new Set([
  "after_script",
  "before_script",
  "entry",
  "run",
  "script",
]);

const scriptsIn = (value: ComposeValue | undefined, key = ""): string[] => {
  if (isComposeString(value)) {
    return SCRIPT_KEYS.has(key) ? [value] : [];
  }

  if (isComposeSequence(value)) {
    return value.flatMap((item) => scriptsIn(item, key));
  }

  return isComposeMapping(value)
    ? Object.entries(value).flatMap(([name, item]) => scriptsIn(item, name))
    : [];
};

/** The parsed YAML of a fence, or null for a part that does not stand alone. */
export const parseYaml = (code: string): ComposeValue => {
  try {
    return parseCompose(code, "sample.yaml");
  } catch {
    return null;
  }
};

const scriptsOf = ({ code, lang }: Fence): string[] => {
  if (SHELL_LANGS.has(lang)) {
    return [typedLines(code)];
  }

  return lang === "yaml" || lang === "yml" ? scriptsIn(parseYaml(code)) : [];
};

const fenceCommands = (fence: Fence): Command[] => {
  const lines = fence.code.split("\n");

  return scriptsOf(fence)
    .flatMap(readCommands)
    .map((words) => {
      const index = lines.findIndex((line) =>
        words.slice(0, 2).every((word) => line.includes(word))
      );

      return { line: fence.line + Math.max(index, 0), words };
    });
};

/** Every command in the fences and in the inline code of a page. */
export const commandsOf = ({ fences, inlineCode }: DocParts): Command[] => [
  ...fences.flatMap(fenceCommands),
  ...inlineCode.flatMap(({ line, text }) =>
    readCommands(text).map((words) => ({ line, words }))
  ),
];

const RUNNERS = [
  ["npx"],
  ["bunx"],
  ["bun", "x"],
  ["npm", "exec"],
  ["npm", "x"],
  ["pnpm", "dlx"],
  ["pnpm", "exec"],
  ["yarn", "dlx"],
] as const;

/** The words behind `npx` and its flags, or behind a runner like it. */
export const wordsBehindRunner = (
  words: readonly string[]
): string[] | undefined => {
  for (const runner of RUNNERS) {
    const start = words.findIndex((_, index) =>
      runner.every((word, offset) => words[index + offset] === word)
    );

    if (start !== -1) {
      const rest = words.slice(start + runner.length);

      const first = rest.findIndex(
        (word, index) =>
          !word.startsWith("-") &&
          !["-p", "--package"].includes(rest[index - 1] ?? "")
      );

      return first === -1 ? [] : rest.slice(first);
    }
  }

  return undefined;
};

const PACKAGE_RE = /^(?:@docker-doctor\/cli|docker-doctor)(?:@[\w.-]+)?$/u;
const BINARY_RE = /^(?:.*\/)?docker-doctor$/u;
const PREFIX_RE = /^(?:\w+=.*|command|env|exec|nohup|sudo|time)$/u;

/** The arguments of docker-doctor, when the command runs it. */
export const cliArguments = (
  words: readonly string[]
): string[] | undefined => {
  const run = wordsBehindRunner(words);

  if (run !== undefined) {
    return PACKAGE_RE.test(run[0] ?? "") ? run.slice(1) : undefined;
  }

  // The pages also write a subcommand on its own, as `rules explain <rule>`.
  if (words[0] === "rules" && words.length > 1) {
    return [...words];
  }

  const own = words.slice(words.indexOf("--") + 1);
  const start = own.findIndex((word) => !PREFIX_RE.test(word));

  return BINARY_RE.test(own[start] ?? "") ? own.slice(start + 1) : undefined;
};

const checkValue = (option: CliOption, value: string): string[] => {
  if (isOpenWord(value)) {
    return [];
  }

  if (option.choices.length > 0 && !option.choices.includes(value)) {
    return [`${option.long} does not take "${value}"`];
  }

  return option.long === "--agent" &&
    !getSkillAgentTypes().some((agent) => agent === value)
    ? [`"${value}" is not an agent id`]
    : [];
};

const checkOperands = (
  name: string,
  { subcommands }: CliCommand,
  operands: readonly string[]
): string[] => {
  const [first] = operands;

  if (first === undefined || operands.some(isOpenWord)) {
    return [];
  }

  if (name === "rules explain") {
    return findRuleByName(first) ? [] : [`"${first}" is not a rule`];
  }

  if (name !== "") {
    return [`docker-doctor ${name} does not take "${first}"`];
  }

  const unknown = describeUnknownCommand(first, subcommands);

  if (unknown !== null) {
    return [`"${first}" is not a command`];
  }

  return operands.length > 1 ? [`"${operands[1]}" is an extra argument`] : [];
};

interface Flag {
  readonly name: string;
  readonly value: string | null;
}

/** The flags in one word, as Commander reads `--name=value`, `-vs` and `-cfile`. */
const splitFlags = (word: string, options: readonly CliOption[]): Flag[] => {
  if (word.startsWith("--")) {
    const [name = "", ...value] = word.split("=");

    return [{ name, value: value.length > 0 ? value.join("=") : null }];
  }

  const [, letter = "", ...rest] = word;
  const name = `-${letter}`;
  const option = options.find(({ short }) => short === name);

  if (rest.length === 0) {
    return [{ name, value: null }];
  }

  return option === undefined || option.value === "none"
    ? [{ name, value: null }, ...splitFlags(`-${rest.join("")}`, options)]
    : [{ name, value: rest.join("") }];
};

/** The problem of a flag that a command does not have. */
export const unknownFlag = (command: string, flag: string): string =>
  ["docker-doctor", command, "has no flag", flag]
    .filter((word) => word !== "")
    .join(" ");

const NO_COMMAND: CliCommand = {
  argumentDefaults: new Map(),
  options: [],
  subcommands: [],
};

/** Checks the words behind `docker-doctor` in a command. */
export const checkArguments = (words: readonly string[]): string[] => {
  const problems: string[] = [];
  const operands: string[] = [];
  let name = "";
  let reading: CliOption | null = null;

  for (const word of words) {
    const { options, subcommands } = CLI_COMMANDS.get(name) ?? NO_COMMAND;

    if (/^--?\w/u.test(word)) {
      reading = null;

      for (const flag of splitFlags(word, options)) {
        const option = options.find(
          ({ long, short }) => long === flag.name || short === flag.name
        );

        if (option === undefined) {
          problems.push(unknownFlag(name, flag.name));
        } else if (flag.value !== null) {
          problems.push(...checkValue(option, flag.value));
        } else if (option.value !== "none") {
          reading = option;
        }
      }
    } else if (reading !== null) {
      problems.push(...checkValue(reading, word));
      reading = reading.value === "many" ? reading : null;
    } else if (operands.length === 0 && subcommands.includes(word)) {
      name = `${name} ${word}`.trim();
    } else {
      operands.push(word);
    }
  }

  return [
    ...problems,
    ...checkOperands(name, CLI_COMMANDS.get(name) ?? NO_COMMAND, operands),
  ];
};

/** What docker-doctor would refuse in the commands of a page. */
export const checkCommands = (commands: readonly Command[]): Snippet[] =>
  commands.flatMap(({ line, words }) =>
    checkArguments(cliArguments(words) ?? []).map((text) => ({ line, text }))
  );
