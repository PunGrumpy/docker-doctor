import type { DockerfileInstruction } from "../types/index";
import { findHeredocOpeners } from "./dockerfile-parser";
import { parseExecForm } from "./exec-form";
import { stripRunFlags } from "./run-flags";
import { splitShellCommands, splitShellWords } from "./shell-words";

const ENV_ASSIGNMENT_WORD_RE = /^[A-Za-z_]\w*=/u;
const SHELL_COMMAND_FLAG_RE = /^-\w*c$/u;
const SHELL_NAME_RE = /(?:^|\/)(?:ba|da|a|z|mk|k)?sh$/u;

// Words that open a command without being the command. In POSIX grammar the
// word after one of them is in command position.
export const SHELL_KEYWORDS: ReadonlySet<string> = new Set([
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

// Only a command that contains one of `names` is worth splitting into words.
const namedCommands = (script: string, names: string[]): string[][] =>
  splitShellCommands(script).flatMap((command) =>
    names.some((name) => command.includes(name)) ? [commandWords(command)] : []
  );

const COMMENT_LINE_RE = /^\s*#/u;
const CONTINUATION_RE = /\\\r?\n/gu;
const OPENER_WORD_RE = /^\S+/u;

// BuildKit runs a `RUN <<EOF` body that starts with `#!` through the program
// that line names, which may be found through env: `#!/usr/bin/env python3`.
const shebangProgram = (line: string): string | undefined => {
  if (!line.trimStart().startsWith("#!")) {
    return undefined;
  }

  const [program, ...rest] = splitShellWords(line.trimStart().slice(2));

  return program !== undefined && baseName(program) === "env"
    ? rest.find((word) => !word.startsWith("-"))
    : program;
};

// The script of a RUN whose heredoc a shell reads: `RUN <<EOF` unless a `#!`
// line names another program, or `RUN bash -e <<EOF`. The parser joins the
// body lines with spaces into `args`, which hides the line breaks, so the body
// is read from `raw`, where each line stands as written. The header line stays
// in front of the body.
const heredocScript = (inst: DockerfileInstruction): string | null => {
  const header = stripRunFlags(inst.heredocHeader ?? "");
  const [heredoc] = findHeredocOpeners(header);

  if (heredoc === undefined) {
    return null;
  }

  const lines = inst.raw.split("\n");
  const opener = lines.findIndex((line) => line.includes("<<"));

  const closer = lines.findIndex(
    (line, index) => index > opener && line.trim() === heredoc.name
  );

  const body = lines.slice(opener + 1, closer === -1 ? undefined : closer);

  const before = commandWords(
    splitShellCommands(header.slice(0, heredoc.index)).at(-1) ?? ""
  );

  // BuildKit runs the body itself only when the opener is the whole command.
  // In `RUN <<EOF cat > notes.txt` the shell runs the words after it, and
  // in `RUN <<EOF env sh` the command that env starts.
  const [command] =
    before.length > 0
      ? before
      : commandWords(header.slice(heredoc.index).replace(OPENER_WORD_RE, ""));

  const reader = command ?? shebangProgram(body[0] ?? "");

  if (reader !== undefined && !SHELL_NAME_RE.test(reader)) {
    return null;
  }

  // An apostrophe in a comment would read as an open quote.
  return [header, ...body.filter((line) => !COMMENT_LINE_RE.test(line))]
    .join("\n")
    .replace(CONTINUATION_RE, " ");
};

/**
 * The text a shell parses for a RUN. A heredoc body is part of it only when
 * a shell runs the body, and then without its comment lines. Otherwise the
 * body is data, such as a file that `cat` writes or a script that `python3`
 * runs, and only the line that opens the heredoc counts.
 */
export const runShellText = (inst: DockerfileInstruction): string =>
  inst.heredocHeader === undefined
    ? inst.args
    : (heredocScript(inst) ?? stripRunFlags(inst.heredocHeader));

/**
 * The words of the commands one RUN starts, from the word that names the
 * command. In shell form, only commands that contain one of `names` are read.
 * Exec form is its own argv, and a shell started with -c runs the script in
 * its next argument.
 */
export const runCommandWords = (
  inst: DockerfileInstruction,
  names: string[]
): string[][] => {
  const argv =
    inst.heredocHeader === undefined ? parseExecForm(inst.args) : null;

  if (argv === null) {
    return namedCommands(stripRunFlags(runShellText(inst)), names);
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
      return namedCommands(commandScript, names);
    }
  }

  return [argv];
};
