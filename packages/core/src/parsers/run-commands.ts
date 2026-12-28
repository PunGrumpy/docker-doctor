import type { DockerfileInstruction } from "../types/index";
import { withoutLineEnd } from "./dockerfile-directives";
import { findHeredocOpeners, isHeredocEnd } from "./dockerfile-parser";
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

// The descriptor that a shell reads its script from, as in `3<<EOF sh /dev/fd/3`.
const scriptDescriptor = (command: string): number | undefined => {
  if (!command.includes("/dev/fd/")) {
    return undefined;
  }

  const [shell, ...rest] = commandWords(command);
  const { operand, readsStdin, runsArgument } = readShellOptions(rest);

  // `-c` runs an argument and `-s` reads stdin, so the operand is no script.
  const script = runsArgument || readsStdin ? "" : (rest[operand] ?? "");
  const fd = DEV_FD_RE.exec(script)?.groups?.fd;

  return shell === undefined || !SHELL_NAME_RE.test(shell) || fd === undefined
    ? undefined
    : Number(fd);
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

// Whether a command runs the heredoc on its stdin. The words before the opener
// decide when there are any, as in `bash -e <<EOF`, and the ones after it
// otherwise: `cat` in `RUN <<EOF cat > notes.txt`, `sh` in `RUN <<EOF env sh`. In
// `RUN <<EOF | sh` the body is the stdin of an empty command and never runs.
const runsBody = (before: string, after: string): boolean => {
  const [command, ...args] = commandWords(before);

  return command === undefined
    ? shellAfterOpener(splitShellWords(after))
    : SHELL_NAME_RE.test(command) && !readShellOptions(args).runsArgument;
};

interface Heredoc {
  /** Where its opener stood in the header. */
  at: number;
  body: string;
  fd: number;
  /** Whether a quote in its name keeps the body as it is written. */
  isQuoted: boolean;
}

interface HeredocHeader {
  heredocs: Heredoc[];
  /** Without the openers, which are redirections and no words of a command. */
  text: string;
}

const QUOTE_RE = /["'\\]/u;

// The bodies follow in the order of their openers. They are read from `raw`,
// because `args` joins the lines with spaces.
const readHeader = ({
  heredocHeader = "",
  heredocStart = 0,
  raw,
}: DockerfileInstruction): HeredocHeader => {
  const written = stripRunFlags(heredocHeader);
  const lines = raw.split("\n");
  const heredocs: Heredoc[] = [];
  let next = heredocStart;
  let text = "";
  let end = 0;

  for (const opener of findHeredocOpeners(written)) {
    const start = next;

    while (next < lines.length && !isHeredocEnd(lines[next], opener)) {
      next += 1;
    }

    text += written.slice(end, opener.index);
    ({ end } = opener);

    heredocs.push({
      at: text.length,
      body: lines.slice(start, next).map(withoutLineEnd).join("\n"),
      fd: opener.fd,
      isQuoted: QUOTE_RE.test(written.slice(opener.index, end)),
    });

    next += 1;
  }

  return { heredocs, text: text + written.slice(end) };
};

const OUTPUT_RE = /\$\(|\u0060/u;

// Whether the shell that opens the heredoc runs a command in its body.
const runsOutput = ({ body, isQuoted }: Heredoc): boolean =>
  !isQuoted && OUTPUT_RE.test(body);

/** What the heredocs of a RUN hold. */
export interface HeredocTexts {
  /** The bodies that no shell runs, such as a file that `cat` writes. */
  data: string[];
  /**
   * The line that opens the heredocs, without them, and each body that a shell
   * runs.
   */
  scripts: string[];
}

// A heredoc belongs to the command it is attached to, so `bash <<A && bash <<B`
// runs both bodies. Of two on one descriptor of one command, as in `bash <<A <<B`,
// only the last is read, but a `$( )` in the first runs. Each command is matched
// only with the openers inside it, which keeps the work linear in the length of the
// header.
const heredocTexts = (inst: DockerfileInstruction): HeredocTexts => {
  const { heredocs, text: header } = readHeader(inst);
  const [first] = heredocs;

  // BuildKit runs a RUN that is one heredoc word as a script on any descriptor.
  if (heredocs.length === 1 && header.trim() === "") {
    const reader = shebangProgram(first.body.split("\n", 1)[0]);

    return reader === undefined || SHELL_NAME_RE.test(reader)
      ? { data: [], scripts: [first.body] }
      : { data: [first.body], scripts: [] };
  }

  const data: string[] = [];
  const scripts = [header];
  let start = 0;
  let next = 0;

  for (const command of splitShellCommands(header)) {
    const end = start + command.length;
    const own: Heredoc[] = [];

    while (next < heredocs.length && heredocs[next].at <= end) {
      own.push(heredocs[next]);
      next += 1;
    }

    const read = new Map(own.map((heredoc) => [heredoc.fd, heredoc]));
    const fd = scriptDescriptor(command) ?? 0;
    const script = read.get(fd);

    const isScript =
      script !== undefined &&
      (fd !== 0 ||
        runsBody(header.slice(start, script.at), header.slice(script.at, end)));

    if (isScript) {
      scripts.push(script.body);
    }

    for (const heredoc of own) {
      const isRead = read.get(heredoc.fd) === heredoc;

      if (
        !(isScript && heredoc === script) &&
        (isRead || runsOutput(heredoc))
      ) {
        data.push(heredoc.body);
      }
    }

    // Each separator is one character.
    start = end + 1;
  }

  return { data, scripts };
};

const knownHeredocs = new WeakMap<DockerfileInstruction, HeredocTexts>();

/**
 * What a RUN with heredocs gives to a shell, and what is data, such as a file that
 * `cat` writes or a script that `python3` runs.
 */
export const readHeredocTexts = (inst: DockerfileInstruction): HeredocTexts => {
  // Every shell rule asks for the same RUN, and a header with thousands of
  // openers takes milliseconds to read.
  let texts = knownHeredocs.get(inst);

  if (texts === undefined) {
    texts = heredocTexts(inst);
    knownHeredocs.set(inst, texts);
  }

  return texts;
};

/** The texts that shells parse for a RUN. */
const runShellTexts = (inst: DockerfileInstruction): string[] =>
  inst.heredocHeader === undefined
    ? [stripRunFlags(inst.args)]
    : readHeredocTexts(inst).scripts;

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
      ? runShellTexts(inst).flatMap(readText)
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
