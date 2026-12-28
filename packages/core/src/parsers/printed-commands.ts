import type { DockerfileInstruction } from "../types/index";
import {
  programWords,
  readInnerScript,
  readRunScript,
  runExecForm,
} from "./run-commands";
import { stripRunFlags } from "./run-flags";
import { maskQuotedText } from "./shell-quotes";
import { readShellScript } from "./shell-script";
import { splitShellWords } from "./shell-words";

// The `&` of a redirection, as in `2>&1` and `&> log`, ends no command.
const SHELL_SEPARATOR_RE = /&&|\|\||[;|\n]|(?<![<>])&(?!>)/gu;

/** Commands that only print their words. */
export const PRINTERS = new Set(["echo", "printf"]);

// A command that only prints. `printf -v` keeps its text in a variable, so the
// first word of a `printf` has to start like a text.
const PRINTING_RE =
  /^\s*(?:echo(?!\S)|printf\s+(?:--\s|"[^"$-]|'[^'-]|[%A-Za-z]))/u;

// What may stand beside an `echo`.
const SILENT_RE = /^\s*(?:$|(?:\[\[?|exit|false|test|true)(?!\S))/u;

// What takes a value or the output of a command into a script: a `$`, a backtick,
// `%NAME%` in cmd.exe, `<(…)`, `>(…)`, and `=(…)` in zsh. Each shell has its own
// ways to run a text with one.
const EXPANSION_RE = /[$\u0060]|%[^%]+%|[<>=]\(/u;

// The characters that end no command and no text in any shell. PowerShell takes
// a curly quote for a straight one, and `^` escapes a quote in cmd.exe.
const PLAIN = String.raw`[^\r\n"&'();<>\\^{|}\u2018-\u201e]`;

const QUOTED = [
  String.raw`"(?:[^\r\n"\\\u201c-\u201e]|\\[^\r\n"\u201c-\u201e])*"`,
  String.raw`'(?:[^\r\n"&'\\^|\u2018-\u201e]|\\[^\r\n"&'^|\u2018-\u201e]|"[^\r\n"&'\\^|\u2018-\u201e]*")*'`,
];

// PowerShell and cmd.exe end a text at `\"`, so what stands between two of them
// has to be plain.
const UNQUOTED = String.raw`(?:${PLAIN}|\\${PLAIN})*`;
const ESCAPED_QUOTES = `"(?:${UNQUOTED}\\\\"${UNQUOTED}\\\\")+${UNQUOTED}"`;

// stderr, or a file by its path. The text in a file such as `/dev/shm/install.sh`
// or `/usr/local/bin/install` may run later.
const REDIRECT = String.raw`>(?:&[12]|>?\s*(?![^\s;&|]*(?:\.[a-z]*sh|/s?bin/[^\s;&|]*)(?![^\s;&|]))/[\w./-]+)(?![^\s;&|])`;

// The parts of a script that every shell splits into the same commands. A pipe,
// a bracket or a `\` outside quotes is no such part. Without brackets a command
// ends only at the next `&&`, `||` or `;`.
const PART_RE = new RegExp(
  [
    `${PLAIN}+`,
    ...QUOTED,
    ESCAPED_QUOTES,
    REDIRECT,
    String.raw`&&|\|\||;`,
  ].join("|"),
  "uy"
);

// On Node a text of 20 million characters overflows the stack of the pattern.
const MAX_PRINTED_LENGTH = 10_000;

const isPlainScript = (script: string): boolean => {
  let at = 0;

  while (at < script.length) {
    PART_RE.lastIndex = at;

    if (!PART_RE.test(script)) {
      return false;
    }

    at = PART_RE.lastIndex;
  }

  return true;
};

/**
 * The commands of a script, split at `&&`, `||`, `;`, `|`, `&` and each line
 * break outside quotes.
 */
export const splitAtSeparators = (script: string): string[] => {
  // A file in a heredoc can hold thousands of lines with nothing to split.
  if (script.search(SHELL_SEPARATOR_RE) === -1) {
    return [script];
  }

  const masked = maskQuotedText(script);
  const commands: string[] = [];
  let start = 0;

  for (const match of masked.matchAll(SHELL_SEPARATOR_RE)) {
    commands.push(script.slice(start, match.index));
    start = match.index + match[0].length;
  }

  commands.push(script.slice(start));

  return commands;
};

// `env echo …`, where another program starts the one that prints.
const isPrinter = (words: string[]): boolean => {
  const [program = "", first = ""] = programWords(words);

  return PRINTERS.has(program) && (first === "--" || !first.startsWith("-"));
};

// Whether a script does no more than print and test, also in the script that it
// gives to a shell. `[[ _ -eq 1 ]]` and `printf %n` evaluate a text, which runs
// nothing without an expansion.
const printsAndTests = (first: string): boolean => {
  const scripts = [first];

  for (const script of scripts) {
    if (
      script.length > MAX_PRINTED_LENGTH ||
      EXPANSION_RE.test(script) ||
      !isPlainScript(script)
    ) {
      return false;
    }

    for (const command of splitAtSeparators(script)) {
      if (!(PRINTING_RE.test(command) || SILENT_RE.test(command))) {
        const words = splitShellWords(command);
        const inner = readInnerScript(words);

        if (inner !== undefined) {
          scripts.push(inner);
        } else if (!isPrinter(words)) {
          return false;
        }
      }
    }
  }

  return true;
};

/**
 * Whether a RUN does no more than print and test, so that nothing in it can run
 * the text it prints: `echo "run npm install first"` installs nothing.
 */
export const onlyPrints = (inst: DockerfileInstruction): boolean => {
  const argv = runExecForm(inst);

  if (argv !== null) {
    const inner = readInnerScript(argv);

    return inner === undefined
      ? PRINTERS.has(argv[0] ?? "") || isPrinter(argv)
      : printsAndTests(inner);
  }

  return (
    inst.heredocHeader === undefined && printsAndTests(stripRunFlags(inst.args))
  );
};

const ASSIGNMENT_RE = /^[A-Za-z_]\w*=/u;
const BLANK_RE = /\s/u;

/**
 * The commands that the strings of a RUN hold, as in `eval "apt-get update"`,
 * `G="apt-get install"; $G curl` and `echo apt-get update | sh`. Something else
 * in the RUN may run them, so no order is known.
 */
export const stringCommands = (inst: DockerfileInstruction): string[][] => {
  if (onlyPrints(inst)) {
    return [];
  }

  const texts = readRunScript(inst).commands.flatMap(
    ({ assignments, words }) => [
      ...assignments.map((word) => word.replace(ASSIGNMENT_RE, "")),
      ...words,
      ...(PRINTERS.has(words[0] ?? "") ? [words.slice(1).join(" ")] : []),
    ]
  );

  // A text of one word cannot name a manager and what it does.
  return texts.flatMap((text) =>
    BLANK_RE.test(text)
      ? readShellScript(text).events.flatMap((event) =>
          event.kind === "command" ? [event.words] : []
        )
      : []
  );
};
