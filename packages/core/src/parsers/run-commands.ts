import type { DockerfileInstruction } from "../types/index";
import { withoutLineEnd } from "./dockerfile-directives";
import { findHeredocOpeners, isHeredocEnd } from "./dockerfile-parser";
import type { HeredocOpener } from "./dockerfile-parser";
import { parseExecForm } from "./exec-form";
import { stripRunFlags } from "./run-flags";
import { readShellScript } from "./shell-script";
import type {
  RunsStdin,
  ShellCommand,
  ShellEvent,
  ShellJoint,
} from "./shell-script";
import { splitShellCommands, splitShellWords } from "./shell-words";

const ENV_ASSIGNMENT_WORD_RE = /^[A-Za-z_]\w*=/u;
export const SHELL_NAME_RE = /(?:^|\/)(?:ba|da|a|z|mk|k)?sh$/u;
const SHORT_OPTIONS_RE = /^[-+]\w/u;

// Words that open a command without being the command. In POSIX grammar the
// word after one of them is in command position.
const SHELL_KEYWORDS: ReadonlySet<string> = new Set([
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
  ["env", new Set(["-a", "--argv0", "-u", "--unset", "-C", "--chdir"])],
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

// The option of env whose value is a command line, as in `env -S "npm ci"`. In a
// cluster it stands behind switches only: `-uS` unsets `S`.
const SPLIT_STRING_RE =
  /^(?:-[^-CSau]*S|--split-string(?:=|$))(?<attached>.*)$/su;

/** The name of a program without its directory. */
export const baseName = (word: string): string =>
  word.slice(word.lastIndexOf("/") + 1);

/**
 * How many words the option at `word` takes: itself, plus the next word when the
 * option wants a separate value.
 */
export const optionWordCount = (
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

    if (
      !word.startsWith("-") ||
      word === "-" ||
      (wrapper === "env" && SPLIT_STRING_RE.test(word))
    ) {
      break;
    }

    if (wrapper === "command" && COMMAND_LOOKUP_OPTION_RE.test(word)) {
      return words.length;
    }

    index += optionWordCount(word, valueOptions);
  }

  return index;
};

// The words with those of the string that `env -S` holds at `at` in its place.
const splitStringAt = (words: string[], at: number): string[] => {
  const word = words[at];
  const attached = SPLIT_STRING_RE.exec(word)?.groups?.attached ?? "";
  const isApart = attached === "" && !word.endsWith("=");

  return [
    ...words.slice(0, at),
    ...splitShellWords(isApart ? (words[at + 1] ?? "") : attached),
    ...words.slice(at + (isApart ? 2 : 1)),
  ];
};

// The index of the word that names the command which `words` run. Leading
// `NAME=value` assignments and a wrapper such as `sudo -E` or `env NAME=value`
// come before it, and so do the `keywords`, such as `then` or `!`.
const programIndex = (
  words: string[],
  keywords?: ReadonlySet<string>
): number => {
  let index = 0;

  while (index < words.length) {
    const word = words[index];
    const wrapper = baseName(word);

    if (ENV_ASSIGNMENT_WORD_RE.test(word) || keywords?.has(word) === true) {
      index += 1;
    } else if (COMMAND_WRAPPERS.has(wrapper)) {
      index = skipWrapperOptions(words, index + 1, wrapper);
    } else {
      break;
    }
  }

  return index;
};

interface Program {
  command: ShellCommand;
  /** The index of the word that names the program. */
  start: number;
}

// Finds the program of a command, also in the string of an `env -S`. A string in
// that string stays unread, because a hostile file could nest any number.
const findProgram = (
  written: ShellCommand,
  keywords?: ReadonlySet<string>
): Program => {
  const at = programIndex(written.words, keywords);

  if (at === 0 || !SPLIT_STRING_RE.test(written.words[at] ?? "")) {
    return { command: written, start: at };
  }

  const command = {
    patterns: splitStringAt(written.patterns, at),
    words: splitStringAt(written.words, at),
  };

  return { command, start: programIndex(command.words, keywords) };
};

/** The words of a command from the one that names its program. */
export const programWords = (
  words: string[],
  keywords?: ReadonlySet<string>
): string[] => {
  const { command, start } = findProgram({ patterns: words, words }, keywords);

  return command.words.slice(start);
};

/** The words of one command in shell text, from the one that names it. */
export const commandWords = (text: string): string[] =>
  programWords(splitShellWords(text), SHELL_KEYWORDS);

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
  // The text that su gives to the shell it starts.
  script?: string;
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
      const attached = word.slice(index + 1);

      return {
        command: true,
        script: attached || next,
        width: attached === "" ? 2 : 1,
      };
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
    script: command ? value : undefined,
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

  const body = lines
    .slice(start, closer === -1 ? undefined : closer)
    .map(withoutLineEnd);

  if (!runsHeredoc(header, openers, heredoc, body)) {
    return null;
  }

  // The shell reader would take the body for the one of an earlier opener.
  const command = headerWords(header, openers, 0, header.length);

  return [...(wholeCommand ? [] : [command]), ...body].join("\n");
};

const heredocScripts = new WeakMap<DockerfileInstruction, string | null>();

/**
 * The lines that a shell reads for a RUN with a heredoc, or null when the body is
 * data, such as a file that `cat` writes or a script that `python3` runs.
 */
export const readHeredocScript = (
  inst: DockerfileInstruction
): string | null => {
  // Every shell rule asks for the same RUN, and a header with thousands of
  // openers takes milliseconds to read.
  let script = heredocScripts.get(inst);

  if (script === undefined) {
    script = heredocScript(inst);
    heredocScripts.set(inst, script);
  }

  return script;
};

/**
 * The text a shell parses for a RUN. A heredoc body is part of it only when
 * a shell runs the body. Otherwise only the line that opens the heredoc counts.
 */
const runShellText = (inst: DockerfileInstruction): string =>
  inst.heredocHeader === undefined
    ? inst.args
    : (readHeredocScript(inst) ?? stripRunFlags(inst.heredocHeader));

/**
 * The words of a RUN in exec form, or null when a shell reads it. BuildKit takes
 * the flags off before it looks for the array.
 */
export const runExecForm = (inst: DockerfileInstruction): string[] | null =>
  inst.heredocHeader === undefined
    ? parseExecForm(stripRunFlags(inst.args))
    : null;

export interface RunCommand {
  /** The `NAME=value` words in front of the command. */
  assignments: string[];
  /**
   * Whether the command runs in a `( )`, in a `$( )`, or in a shell that is one
   * command of several, as in `useradd app && su app -c "…"`.
   */
  isInSubshell: boolean;
  kind: "command";
  /** The words with a `_` for each `*`, `?`, `[` and `{` in quotes. */
  patterns: string[];
  /** The words from the one that names the command. */
  words: string[];
}

type RunEvent =
  | RunCommand
  | ShellJoint
  /** A shell that runs one of its words, as in `bash -c "…"`, up to that word. */
  | { kind: "shell"; words: string[] };

interface RunScript {
  commands: RunCommand[];
  events: RunEvent[];
  hasFunction: boolean;
}

interface InnerScript {
  text: string;
  /** The name and the options of the shell that runs it. */
  words: string[];
}

// The script that `su` gives to a shell, as in `su app -c "npm ci"`. What stands
// behind a `--` are the options of that shell.
const suScript = (words: string[]): string | undefined => {
  let index = 0;
  let script: string | undefined;

  while (index < words.length && words[index] !== "--") {
    const option = readSuWord(words[index], words[index + 1]);

    if (option.shell !== undefined && !SHELL_NAME_RE.test(option.shell)) {
      return undefined;
    }

    script = option.script ?? script;
    index += option.width;
  }

  const rest = words.slice(index + 1);
  const { operand, runsArgument } = readShellOptions(rest);

  return script ?? (runsArgument ? rest[operand] : undefined);
};

// The text that the command gives to a shell to run.
const innerScript = (words: string[]): InnerScript | undefined => {
  const [program = ""] = words;

  if (baseName(program) === "su") {
    const text = suScript(words.slice(1));

    return text === undefined ? undefined : { text, words: [program] };
  }

  if (!SHELL_NAME_RE.test(program)) {
    return undefined;
  }

  const { operand, runsArgument } = readShellOptions(words.slice(1));
  const text = runsArgument ? words[operand + 1] : undefined;

  return text === undefined
    ? undefined
    : { text, words: words.slice(0, operand + 1) };
};

/** The script that a command gives to a shell, as in `sudo sh -c "npm ci"`. */
export const readInnerScript = (words: string[]): string | undefined =>
  innerScript(programWords(words))?.text;

// Whether the command runs its stdin, as in `sudo bash -e <<EOF`.
const runsStdin: RunsStdin = (words) => {
  const { command, start } = findProgram({ patterns: words, words });
  const [program = "", ...args] = command.words.slice(start);

  return baseName(program) === "su"
    ? suReadsStdin(args)
    : SHELL_NAME_RE.test(program) && !readShellOptions(args).runsArgument;
};

const NO_WORDS: string[] = [];

const readCommand = (
  written: ShellCommand,
  isInSubshell: boolean
): RunCommand => {
  const { command, start } = findProgram(written);
  const { patterns, words } = command;

  if (start === 0) {
    return {
      assignments: NO_WORDS,
      isInSubshell,
      kind: "command",
      patterns,
      words,
    };
  }

  return {
    assignments: words
      .slice(0, start)
      .filter((word) => ENV_ASSIGNMENT_WORD_RE.test(word)),
    isInSubshell,
    kind: "command",
    patterns: patterns.slice(start),
    words: words.slice(start),
  };
};

// A script that is being read. One shell can give a script to another.
interface OpenScript {
  depth: number;
  events: ShellEvent[];
  isInSubshell: boolean;
  next: number;
}

const depthChange = ({ kind }: ShellJoint): number => {
  if (kind === "open") {
    return 1;
  }

  return kind === "close" ? -1 : 0;
};

const readEvents = (
  first: ShellEvent[],
  onInner: (text: string) => ShellEvent[]
): RunEvent[] => {
  const events: RunEvent[] = [];

  const open: OpenScript[] = [
    { depth: 0, events: first, isInSubshell: false, next: 0 },
  ];

  for (let script = open.at(-1); script !== undefined; script = open.at(-1)) {
    const event = script.events[script.next];
    script.next += 1;

    if (event === undefined) {
      open.pop();

      if (open.length > 0) {
        events.push({ kind: "close" });
      }
    } else if (event.kind === "command") {
      const isInSubshell = script.isInSubshell || script.depth > 0;
      const command = readCommand(event, isInSubshell);
      const inner = innerScript(command.words);
      events.push(command);

      if (inner !== undefined) {
        events.push({ kind: "shell", words: inner.words });
        open.push({
          depth: 0,
          events: onInner(inner.text),
          isInSubshell: isInSubshell || script.events.length > 1,
          next: 0,
        });
      }
    } else {
      script.depth += depthChange(event);
      events.push(event);
    }
  }

  return events;
};

const runScripts = new WeakMap<DockerfileInstruction, RunScript>();

/**
 * What one RUN runs, in the order in which the commands end. The script of a
 * `sh -c "…"` or a `su -c "…"` is read as well, in shell form and in exec form.
 */
export const readRunScript = (inst: DockerfileInstruction): RunScript => {
  const known = runScripts.get(inst);

  if (known !== undefined) {
    return known;
  }

  let hasFunction = false;

  const readText = (text: string): ShellEvent[] => {
    const script = readShellScript(text, runsStdin);
    hasFunction ||= script.hasFunction;

    return script.events;
  };

  const argv = runExecForm(inst);

  const events = readEvents(
    argv === null
      ? readText(stripRunFlags(runShellText(inst)))
      : [{ kind: "command", patterns: argv, words: argv }],
    readText
  );

  const script: RunScript = {
    commands: events.filter((event) => event.kind === "command"),
    events,
    hasFunction,
  };

  runScripts.set(inst, script);

  return script;
};

/** The words of the commands one RUN starts, each from the one that names it. */
export const runCommandWords = (inst: DockerfileInstruction): string[][] =>
  readRunScript(inst).commands.map(({ words }) => words);
