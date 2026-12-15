import type { DockerfileInstruction } from "../types/index";
import { parseExecForm } from "./exec-form";
import { stripRunFlags } from "./run-flags";
import { splitShellCommands, splitShellWords } from "./shell-words";

const ENV_ASSIGNMENT_WORD_RE = /^[A-Za-z_]\w*=/u;
const SHELL_COMMAND_FLAG_RE = /^-\w*c$/u;
const SHELL_NAME_RE = /(?:^|\/)(?:ba|da|a|z|k)?sh$/u;

// Words that open a command without being the command. In POSIX grammar the
// word after one of them is in command position.
const SHELL_KEYWORDS = new Set([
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

// A heredoc opener, but not the `<<<` of a here-string.
const HEREDOC_RE =
  /(?<!<)<<-?(?<quote>['"]?)(?<delimiter>[^\s'"<>;&|()]+)\k<quote>/u;

const COMMENT_LINE_RE = /^\s*#/u;

// The script of a RUN whose heredoc a shell reads: `RUN <<EOF`, or
// `RUN bash -e <<EOF`. The parser joins the body lines with spaces into
// `args`, which hides the line breaks, so the body is read from `raw`, where
// each line stands as written. The header line stays in front of the body.
const heredocScript = (inst: DockerfileInstruction): string | null => {
  const header = stripRunFlags(inst.heredocHeader ?? "");
  const heredoc = HEREDOC_RE.exec(header);

  if (heredoc === null) {
    return null;
  }

  const [reader] = commandWords(
    splitShellCommands(header.slice(0, heredoc.index)).at(-1) ?? ""
  );

  if (reader !== undefined && !SHELL_NAME_RE.test(reader)) {
    return null;
  }

  const delimiter = heredoc.groups?.delimiter;
  const lines = inst.raw.split("\n");
  const opener = lines.findIndex((line) => line.includes("<<"));

  const closer = lines.findIndex(
    (line, index) => index > opener && line.trim() === delimiter
  );

  // An apostrophe in a comment would read as an open quote.
  const body = lines
    .slice(opener + 1, closer === -1 ? undefined : closer)
    .filter((line) => !COMMENT_LINE_RE.test(line));

  return [header, ...body].join("\n");
};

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
  const script = heredocScript(inst);

  if (script !== null) {
    return namedCommands(script, names);
  }

  const argv = parseExecForm(inst.args);

  if (argv === null) {
    return namedCommands(stripRunFlags(inst.heredocHeader ?? inst.args), names);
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
