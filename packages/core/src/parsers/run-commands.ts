import type { DockerfileInstruction } from "../types/index";
import { findHeredocOpeners, isHeredocEnd } from "./dockerfile-parser";
import type { HeredocOpener } from "./dockerfile-parser";
import { parseExecForm } from "./exec-form";
import { stripRunFlags } from "./run-flags";
import { splitShellCommands, splitShellWords } from "./shell-words";

const ENV_ASSIGNMENT_WORD_RE = /^[A-Za-z_]\w*=/u;
const SHELL_COMMAND_FLAG_RE = /^-\w*c$/u;
const SHELL_NAME_RE = /(?:^|\/)(?:ba|da|a|z|mk|k)?sh$/u;
const SHORT_OPTIONS_RE = /^[-+]\w/u;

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

// The header between `from` and `to` without the openers in it, which are
// redirections, not command words.
const headerWords = (
  header: string,
  openers: HeredocOpener[],
  from: number,
  to: number
): string => {
  let text = "";
  let at = from;

  for (const opener of openers) {
    if (opener.index >= from && opener.end <= to) {
      text += header.slice(at, opener.index);
      at = opener.end;
    }
  }

  return text + header.slice(at, to);
};

interface ShellOptions {
  // The index of the first operand, such as a script path.
  operand: number;
  // `-s`, which makes the shell read its stdin and take operands as `$1`.
  readsStdin: boolean;
  // `-c`, which makes the shell run an argument instead of its stdin.
  runsArgument: boolean;
}

// Reads the options of a shell up to `--` or its first operand. A short
// cluster may hold `c` or `s` anywhere (`-ec`, `-es`), and `-o` or `-O` takes the next
// word as its value, as in `bash -euo pipefail`.
const readShellOptions = (words: string[]): ShellOptions => {
  let index = 0;
  let readsStdin = false;
  let runsArgument = false;

  while (index < words.length) {
    const word = words[index];

    if (word === "--") {
      return { operand: index + 1, readsStdin, runsArgument };
    }

    if (word.startsWith("--")) {
      index += 1;
    } else if (SHORT_OPTIONS_RE.test(word)) {
      readsStdin ||= word.startsWith("-") && word.includes("s");
      runsArgument ||= word.startsWith("-") && word.includes("c");
      index += /[oO]/u.test(word) ? 2 : 1;
    } else {
      break;
    }
  }

  return { operand: index, readsStdin, runsArgument };
};

const DEV_FD_RE = /^\/dev\/fd\/(?<fd>\d+)$/u;

// The heredoc that the shell in one simple command runs as its script, as
// in `3<<EOF sh /dev/fd/3`. A redirection reaches only its own command, and
// of two openers on one descriptor the shell sees the last.
const commandDescriptorScript = (
  header: string,
  own: HeredocOpener[],
  start: number,
  end: number
): HeredocOpener | undefined => {
  const [shell, ...rest] = commandWords(headerWords(header, own, start, end));
  const { operand, readsStdin, runsArgument } = readShellOptions(rest);

  // `-c` runs an argument and `-s` reads stdin, so the operand is no script.
  const script = runsArgument || readsStdin ? "" : (rest[operand] ?? "");
  const fd = DEV_FD_RE.exec(script)?.groups?.fd;

  if (shell === undefined || !SHELL_NAME_RE.test(shell) || fd === undefined) {
    return undefined;
  }

  return own.findLast((opener) => opener.fd === Number(fd));
};

// `RUN 3<<EOF sh /dev/fd/3`: a shell given a descriptor's heredoc as its
// script, which BuildKit runs. Each command is matched only with the openers
// inside it, which keeps the work linear in the length of the header.
const descriptorScript = (
  header: string,
  openers: HeredocOpener[]
): HeredocOpener | undefined => {
  if (!header.includes("/dev/fd/")) {
    return undefined;
  }

  let start = 0;
  let next = 0;

  for (const command of splitShellCommands(header)) {
    const end = start + command.length;
    const own: HeredocOpener[] = [];

    while (next < openers.length && openers[next].index < end) {
      own.push(openers[next]);
      next += 1;
    }

    const opener =
      own.length > 0 && command.includes("/dev/fd/")
        ? commandDescriptorScript(header, own, start, end)
        : undefined;

    if (opener !== undefined) {
      return opener;
    }

    // Each separator is one character.
    start = end + 1;
  }

  return undefined;
};

// util-linux su's options that make it run a command, and those that take
// a value. `-s` and `--shell` name the program su starts.
const SU_COMMAND_OPTIONS = new Set(["--command", "--session-command"]);
const SU_VALUE_LETTERS = new Set(["G", "g", "s", "w"]);

const SU_VALUE_OPTIONS = new Set([
  "--group",
  "--shell",
  "--supp-group",
  "--whitelist-environment",
]);

interface SuOption {
  command: boolean;
  shell?: string;
  // How many words the option takes, itself included.
  width: number;
}

const NO_SU_OPTION: SuOption = { command: false, width: 1 };

// One short cluster, such as `-lc`, `-c'cat'` or `-s/bin/cat`. A letter
// that takes a value ends the cluster, and the value is the rest of the word
// or the next word.
const readSuCluster = (word: string, next: string | undefined): SuOption => {
  for (let index = 1; index < word.length; index += 1) {
    const letter = word[index];

    if (letter === "c") {
      return { ...NO_SU_OPTION, command: true };
    }

    if (SU_VALUE_LETTERS.has(letter)) {
      const attached = word.slice(index + 1);

      return {
        command: false,
        shell: letter === "s" ? attached || next : undefined,
        width: attached === "" ? 2 : 1,
      };
    }
  }

  return NO_SU_OPTION;
};

// One long option, such as `--command=cat` or `--shell /bin/sh`.
const readSuLong = (word: string, next: string | undefined): SuOption => {
  const equals = word.indexOf("=");
  const name = equals === -1 ? word : word.slice(0, equals);
  const value = equals === -1 ? next : word.slice(equals + 1);
  const command = SU_COMMAND_OPTIONS.has(name);
  const takesValue = command || SU_VALUE_OPTIONS.has(name);

  return {
    command,
    shell: name === "--shell" ? value : undefined,
    width: takesValue && equals === -1 ? 2 : 1,
  };
};

const readSuWord = (word: string, next: string | undefined): SuOption => {
  if (word.startsWith("--")) {
    return readSuLong(word, next);
  }

  return word.length > 1 && word.startsWith("-")
    ? readSuCluster(word, next)
    : NO_SU_OPTION;
};

// Whether `su` with these words starts a shell that reads its stdin. su
// takes its options anywhere before `--`, so `su app -c cat` runs a command,
// and the words after `--` go to the shell, read as a shell's own options.
const suReadsStdin = (words: string[]): boolean => {
  let shell: string | undefined;
  let index = 0;

  while (index < words.length && words[index] !== "--") {
    const option = readSuWord(words[index], words[index + 1]);

    if (option.command) {
      return false;
    }

    shell = option.shell ?? shell;
    index += option.width;
  }

  return (
    (shell === undefined || SHELL_NAME_RE.test(shell)) &&
    !readShellOptions(words.slice(index + 1)).runsArgument
  );
};

// Commands that start another command, whose own `--` ends their options
// and not the search for a shell: `env -- sh`, `timeout -- 5 sh`.
const LAUNCHERS = new Set([
  "busybox",
  "chroot",
  "command",
  "env",
  "exec",
  "nice",
  "nohup",
  "sudo",
  "time",
  "timeout",
  "xargs",
]);

// Whether the command after the opener runs the body in a shell: one of its
// words names a shell that `-c` does not turn to an argument. A wrapper such
// as `env`, `exec` or `timeout 5` may come first. A `--` stops the search
// unless the command it belongs to is a launcher, so in `cat -- sh` the word
// `sh` is only a file name. `su app` starts the user's shell on stdin unless
// it is given a command.
const shellAfterOpener = (words: string[]): boolean => {
  let owner = words[0] ?? "";

  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];

    if (SHELL_NAME_RE.test(word)) {
      return !readShellOptions(words.slice(index + 1)).runsArgument;
    }

    if (baseName(word) === "su") {
      return suReadsStdin(words.slice(index + 1));
    }

    if (word === "--") {
      if (!LAUNCHERS.has(baseName(owner))) {
        return false;
      }

      owner = words[index + 1] ?? "";
    }
  }

  return false;
};

// Whether a shell runs the body of `heredoc`. A command before the opener
// reads it when that command is a shell without `-c`. With none, BuildKit
// runs the body itself only when the opener is the whole command, and the
// shell otherwise runs the command after it: `cat` in
// `RUN <<EOF cat > notes.txt`, `sh` in `RUN <<EOF env sh`. With no command
// at all but other text, as in `RUN <<EOF | sh`, the body is the stdin of an
// empty command and never runs.
const runsHeredoc = (
  header: string,
  openers: HeredocOpener[],
  heredoc: HeredocOpener,
  body: string[]
): boolean => {
  const earlier = openers.slice(0, openers.indexOf(heredoc));

  // Earlier openers are redirections, not command words.
  const words = earlier.map((opener, at) =>
    header.slice(at === 0 ? 0 : earlier[at - 1].end, opener.index)
  );

  const beforeOpener = [
    ...words,
    header.slice(earlier.at(-1)?.end ?? 0, heredoc.index),
  ].join("");

  const [command, ...args] = commandWords(
    splitShellCommands(beforeOpener).at(-1) ?? ""
  );

  if (command !== undefined) {
    return SHELL_NAME_RE.test(command) && !readShellOptions(args).runsArgument;
  }

  const after = splitShellWords(
    splitShellCommands(
      headerWords(header, openers, heredoc.end, header.length)
    )[0] ?? ""
  );

  if (after.length > 0) {
    return shellAfterOpener(after);
  }

  const reader = shebangProgram(body[0] ?? "");

  return (
    headerWords(header, openers, 0, header.length).trim() === "" &&
    (reader === undefined || SHELL_NAME_RE.test(reader))
  );
};

// The script of a RUN whose heredoc a shell reads: `RUN <<EOF` unless a `#!`
// line names another program, or `RUN bash -e <<EOF`. A heredoc on another
// descriptor than stdin is data, even after `sh`, unless the shell is given
// that descriptor as its script, and of two on stdin the shell reads the
// last. The parser joins the body lines with spaces into `args`, which hides
// the line breaks, so the body is read from `raw`, where each line stands as
// written. The header line stays in front of the body when a shell reads it.
const heredocScript = (inst: DockerfileInstruction): string | null => {
  const header = stripRunFlags(inst.heredocHeader ?? "");
  const openers = findHeredocOpeners(header);
  const [first] = openers;

  // BuildKit runs a RUN that is one heredoc word as a script on any descriptor.
  const wholeCommand =
    openers.length === 1 &&
    header.slice(0, first.index).trim() === "" &&
    header.slice(first.end).trim() === "";

  const heredoc = wholeCommand
    ? first
    : (openers.findLast(({ fd }) => fd === 0) ??
      descriptorScript(header, openers));

  if (heredoc === undefined) {
    return null;
  }

  const earlier = openers.slice(0, openers.indexOf(heredoc));
  const lines = inst.raw.split("\n");

  // Bodies follow in opener order, so skip those of the earlier openers.
  // Each search starts where the last body ended, to read every line once.
  let start = inst.heredocStart ?? 0;

  for (const opener of earlier) {
    while (start < lines.length && !isHeredocEnd(lines[start], opener)) {
      start += 1;
    }

    start += 1;
  }

  const closer = lines.findIndex(
    (line, index) => index >= start && isHeredocEnd(line, heredoc)
  );

  const body = lines.slice(start, closer === -1 ? undefined : closer);

  if (!runsHeredoc(header, openers, heredoc, body)) {
    return null;
  }

  // An apostrophe in a comment would read as an open quote.
  const script = body.filter((line) => !COMMENT_LINE_RE.test(line));

  return [...(wholeCommand ? [] : [header]), ...script]
    .join("\n")
    .replace(CONTINUATION_RE, " ");
};

const heredocScripts = new WeakMap<DockerfileInstruction, string>();

/**
 * The text a shell parses for a RUN. A heredoc body is part of it only when
 * a shell runs the body, and then without its comment lines. Otherwise the
 * body is data, such as a file that `cat` writes or a script that `python3`
 * runs, and only the line that opens the heredoc counts.
 */
export const runShellText = (inst: DockerfileInstruction): string => {
  if (inst.heredocHeader === undefined) {
    return inst.args;
  }

  // Every shell rule asks for the same RUN, and a header with thousands of
  // openers takes milliseconds to read.
  let text = heredocScripts.get(inst);

  if (text === undefined) {
    text = heredocScript(inst) ?? stripRunFlags(inst.heredocHeader);
    heredocScripts.set(inst, text);
  }

  return text;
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
