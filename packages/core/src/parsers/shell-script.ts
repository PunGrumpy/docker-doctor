// Reads a shell script the way a shell does, far enough to know which commands
// it runs and what joins them. A stack takes the place of recursion, since a
// hostile RUN can nest thousands of `$(`.

import { withoutLineEnd } from "./dockerfile-directives";
import type { HeredocOpener } from "./dockerfile-parser";

export interface ShellCommand {
  /** The words with a `_` for each `*`, `?`, `[` and `{` that a quote protects. */
  patterns: string[];
  /**
   * The words without their quotes. A variable stays as written, and `$()` stands
   * for the output of a command, whose own commands are read apart.
   */
  words: string[];
}

type JointKind =
  | "background"
  | "branch"
  | "branch-end"
  | "branch-start"
  | "close"
  | "open"
  | "pipe";

/**
 * What stands between two commands: a `|` or `|&`, an `&` that leaves the command
 * before it to run beside the next one, or the start or the end of a `( )`, a
 * `$( )`, a backtick pair or a `<( )`. An `if` or a `case` starts its branches,
 * an `elif`, an `else` or a `;;` starts the next one, and a `fi` or an `esac`
 * ends them.
 */
export interface ShellJoint {
  kind: JointKind;
}

export type ShellEvent = (ShellCommand & { kind: "command" }) | ShellJoint;

interface Span {
  end: number;
  start: number;
}

interface ShellScript {
  /** Where each comment stands, from its `#` up to the end of its line. */
  comments: Span[];
  /** In the order in which the commands end. */
  events: ShellEvent[];
  /** Whether a part of the script is a function, which runs where it is called. */
  hasFunction: boolean;
}

interface PartialWord {
  // Whether no quote and no backslash is a part of the word.
  isBare: boolean;
  // The last character. To look it up in a word that grows piece by piece would
  // copy the whole word each time.
  last: string;
  pattern: string;
  text: string;
}

// What a `case` waits for: its `in`, the `)` behind a pattern, or its `;;`.
type CasePart = "subject" | "pattern" | "body";

type Redirect = "" | "file" | "heredoc" | "tabbed heredoc";

interface CommandFrame {
  cases: CasePart[];
  close: "" | ")" | "`";
  isTest: boolean;
  kind: "command";
  namesFunction: boolean;
  patterns: string[];
  // What the next word is for, when it stands behind a redirection.
  redirect: Redirect;
  word: PartialWord | null;
  words: string[];
}

type TextKind = "arithmetic" | "array" | "default" | "group" | "parameter";

// Text inside a word, up to the character that ends it. `depth` counts the
// brackets that are still open.
interface TextFrame {
  depth: number;
  kind: TextKind;
}

interface StringFrame {
  kind: "string";
}

// The body of a heredoc whose name has no quote. A shell reads it as a string in which a
// `"` is a character, and runs each `$( )` in it.
interface BodyFrame {
  /** How many bodies it stands in, itself included. */
  depth: number;
  end: number;
  kind: "body";
  /** Where the script goes on behind it. */
  next: number;
}

type QuotedFrame = BodyFrame | StringFrame;

// A heredoc whose body starts behind the next line break.
interface Heredoc extends Pick<HeredocOpener, "name" | "stripTabs"> {
  isQuoted: boolean;
  /** The command that reads it. */
  words: string[];
}

/** Whether the command runs what it reads, as `bash -e` does. */
export type RunsStdin = (words: string[]) => boolean;

interface Lexer {
  at: number;
  /** How many of the open commands stand in backticks. */
  backticks: number;
  readonly bodies: BodyFrame[];
  closers?: Map<number, number>;
  readonly comments: Span[];
  readonly commands: CommandFrame[];
  readonly events: ShellEvent[];
  readonly frames: (CommandFrame | QuotedFrame | TextFrame)[];
  hasFunction: boolean;
  heredocs: Heredoc[];
  readonly lastApostrophe: number;
  readonly lastCaseEnd: number;
  lastLines?: Map<string, number>;
  readonly runsStdin: RunsStdin;
  readonly script: CommandFrame;
  readonly text: string;
}

// A word after one of them is in command position. Only `case`, `[[` and
// `function` change how the text behind them reads.
const RESERVED_WORDS = new Set([
  "!",
  "do",
  "done",
  "elif",
  "else",
  "fi",
  "if",
  "then",
  "until",
  "while",
  "{",
  "}",
]);

// One of each, as a hostile RUN can hold a hundred thousand pipes.
const PIPE: ShellJoint = { kind: "pipe" };
const BACKGROUND: ShellJoint = { kind: "background" };
const OPEN: ShellJoint = { kind: "open" };
const CLOSE: ShellJoint = { kind: "close" };

const BRANCH_START: ShellJoint = { kind: "branch-start" };
const BRANCH: ShellJoint = { kind: "branch" };
const BRANCH_END: ShellJoint = { kind: "branch-end" };

const BRANCH_JOINTS = new Map([
  ["elif", BRANCH],
  ["else", BRANCH],
  ["fi", BRANCH_END],
  ["if", BRANCH_START],
]);

const CASE_END = "esac";
const TEST_END = "]]";

// A shell splits words at these three. A no-break space, a carriage return and
// every other blank is a character of a word.
const PLAIN_RE = /[^ \t\n"#$&'();<>\\`|]+/uy;
const PLAIN_IN_STRING_RE = /[^"$\\`]+/uy;
const PLAIN_IN_PARAMETER_RE = /[^"$'\\`}]+/uy;
const PLAIN_IN_DEFAULT_RE = /[^"$\\`}]+/uy;
const PLAIN_IN_BRACKETS_RE = /[^"$'()\\`]+/uy;
const PLAIN_IN_ARRAY_RE = /[^ \t\n"$'()\\`]+/uy;
const DEFAULT_START_RE = /\$\{!?(?:\w+|[!#$*?@-])(?:\[[^\]"$`]*\])?:?[-+=?]/uy;
const JOINED_BLANKS_RE = /(?:[ \t\n]|\\\r?\n)+/uy;
const COMMENT_LINE_RE = /^[ \t]*#[^\n]*/gmu;
const CONTINUATION_RE = /\\\r?\n/uy;
const COMMENT_RE = /[^\n]*/uy;
const COMMENT_IN_BACKTICKS_RE = /(?:[^\n\\`]|\\[^\n]?)*/uy;
const EMPTY_BRACKETS_RE = /\([ \t\n]*\)/uy;
const REDIRECT_RE = /&>>?|<<<|<<-?|<&|<>|<|>>|>&|>\||>/uy;
const CASE_BREAK_RE = /;;&?|;&/uy;
const ANSI_STRING_START = "$'";
const ANSI_STRING_STOP_RE = /['\\]/gu;
const BLANK_RE = /[ \t\n]/u;
const DESCRIPTOR_RE = /^\d+$/u;
const ARRAY_START_RE = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=$/u;
const PATTERN_STARTS = new Set(["!", "*", "+", "?", "@"]);
const GLOB_CHARS_RE = /[*?[{]/gu;
const STRING_ESCAPES = new Set(['"', "$", "`", "\\"]);
const OUTPUT = "$()";

// How much of the text the pattern takes from here on.
const lengthAt = (lexer: Lexer, pattern: RegExp): number => {
  pattern.lastIndex = lexer.at;

  return pattern.test(lexer.text) ? pattern.lastIndex - lexer.at : 0;
};

const createCommandFrame = (close: CommandFrame["close"]): CommandFrame => ({
  cases: [],
  close,
  isTest: false,
  kind: "command",
  namesFunction: false,
  patterns: [],
  redirect: "",
  word: null,
  words: [],
});

const currentCommand = (lexer: Lexer): CommandFrame =>
  lexer.commands.at(-1) ?? lexer.script;

const addText = (lexer: Lexer, text: string, isBare: boolean): void => {
  const frame = currentCommand(lexer);
  frame.word ??= { isBare: true, last: "", pattern: "", text: "" };
  frame.word.last = text.at(-1) ?? frame.word.last;
  frame.word.text += text;
  frame.word.pattern += isBare ? text : text.replaceAll(GLOB_CHARS_RE, "_");
  frame.word.isBare &&= isBare;
};

// Adds the text up to `end` as it is written.
const addWritten = (lexer: Lexer, length: number): void => {
  addText(lexer, lexer.text.slice(lexer.at, lexer.at + length), true);
  lexer.at += length;
};

// Whether the word is a part of a `case` and not of a command.
const endCaseWord = (
  { events }: Lexer,
  frame: CommandFrame,
  word: PartialWord
): boolean => {
  const part = frame.cases.at(-1);

  if (part === "subject") {
    if (word.isBare && word.text === "in") {
      frame.cases[frame.cases.length - 1] = "pattern";
    }

    return true;
  }

  if (word.isBare && word.text === CASE_END && frame.words.length === 0) {
    frame.cases.pop();
    events.push(BRANCH_END);

    return true;
  }

  return part === "pattern";
};

// Whether the word is a part of the grammar in front of a command.
const isReserved = (
  lexer: Lexer,
  frame: CommandFrame,
  { isBare, text }: PartialWord
): boolean => {
  if (!isBare || frame.words.length > 0) {
    return false;
  }

  if (text === "case" && lexer.at < lexer.lastCaseEnd) {
    frame.cases.push("subject");
    lexer.events.push(BRANCH_START);

    return true;
  }

  if (text === "function") {
    frame.namesFunction = true;
    lexer.hasFunction = true;

    return true;
  }

  frame.isTest = text === "[[";

  const joint = BRANCH_JOINTS.get(text);

  if (joint !== undefined) {
    lexer.events.push(joint);
  }

  return RESERVED_WORDS.has(text);
};

const endWord = (lexer: Lexer): void => {
  const frame = currentCommand(lexer);
  const { word } = frame;

  if (word === null) {
    return;
  }

  frame.word = null;

  if (frame.redirect !== "") {
    if (frame.redirect !== "file") {
      lexer.heredocs.push({
        isQuoted: !word.isBare,
        name: word.text,
        stripTabs: frame.redirect === "tabbed heredoc",
        words: frame.words,
      });
    }

    frame.redirect = "";
  } else if (frame.namesFunction) {
    frame.namesFunction = false;
  } else if (frame.isTest) {
    frame.isTest = !(word.isBare && word.text === TEST_END);
  } else if (
    !(endCaseWord(lexer, frame, word) || isReserved(lexer, frame, word))
  ) {
    frame.words.push(word.text);
    frame.patterns.push(word.pattern);
  }
};

const endCommand = (lexer: Lexer): void => {
  endWord(lexer);

  const frame = currentCommand(lexer);
  frame.isTest = false;
  frame.redirect = "";

  if (frame.words.length > 0) {
    lexer.events.push({
      kind: "command",
      patterns: frame.patterns,
      words: frame.words,
    });
    frame.patterns = [];
    frame.words = [];
  }
};

const openCommand = (lexer: Lexer, close: CommandFrame["close"]): void => {
  const frame = createCommandFrame(close);
  lexer.frames.push(frame);
  lexer.commands.push(frame);
  lexer.events.push(OPEN);
  lexer.backticks += close === "`" ? 1 : 0;
};

const closeCommand = (lexer: Lexer): void => {
  endCommand(lexer);
  lexer.backticks -= currentCommand(lexer).close === "`" ? 1 : 0;
  lexer.frames.pop();
  lexer.commands.pop();
  lexer.events.push(CLOSE);
};

// The bracket that closes each `(`, without a look at quotes. Only this tells
// the `((` of arithmetic from the one that opens two subshells.
const findClosers = (script: string): Map<number, number> => {
  const text = script.replaceAll(COMMENT_LINE_RE, (line) =>
    " ".repeat(line.length)
  );

  const closers = new Map<number, number>();
  const open: number[] = [];

  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "(") {
      open.push(index);
    } else if (text[index] === ")") {
      const start = open.pop();

      if (start !== undefined) {
        closers.set(start, index);
      }
    }
  }

  return closers;
};

const isArithmetic = (lexer: Lexer, bracket: number): boolean => {
  if (!lexer.text.startsWith("((", bracket)) {
    return false;
  }

  lexer.closers ??= findClosers(lexer.text);

  const outer = lexer.closers.get(bracket);
  const inner = lexer.closers.get(bracket + 1);

  return outer === undefined || inner === undefined || inner + 1 === outer;
};

const openText = (
  lexer: Lexer,
  kind: TextKind,
  length: number,
  depth: number
): void => {
  addWritten(lexer, length);
  lexer.frames.push({ depth, kind });
};

const openOutput = (
  lexer: Lexer,
  close: CommandFrame["close"],
  length: number
): void => {
  addText(lexer, OUTPUT, false);
  lexer.at += length;
  openCommand(lexer, close);
};

// In a string, an apostrophe in the default value of a variable is a character as any
// other one: `"${GREETING:-it's ready}"`. It quotes in a pattern: `"${NAME%'"'*}"`.
const isDefaultInString = (lexer: Lexer): boolean => {
  const kind = lexer.frames.at(-1)?.kind;

  return (
    (kind === "string" || kind === "default" || kind === "body") &&
    lengthAt(lexer, DEFAULT_START_RE) > 0
  );
};

const readDollar = (lexer: Lexer): void => {
  const { at, text } = lexer;

  if (text.startsWith("${", at)) {
    openText(lexer, isDefaultInString(lexer) ? "default" : "parameter", 2, 1);
  } else if (isArithmetic(lexer, at + 1)) {
    openText(lexer, "arithmetic", 3, 2);
  } else if (text[at + 1] === "(") {
    openOutput(lexer, ")", 2);
  } else {
    addWritten(lexer, 1);
  }
};

// A `$'…'`, in which a backslash protects an apostrophe. A pattern for all of it
// overflows the stack of Node.js on a long one.
const readAnsiString = (lexer: Lexer): void => {
  const { text } = lexer;
  const start = lexer.at + ANSI_STRING_START.length;
  let end = start;

  while (end < text.length && text[end] !== "'") {
    ANSI_STRING_STOP_RE.lastIndex = text[end] === "\\" ? end + 2 : end;
    end = ANSI_STRING_STOP_RE.exec(text)?.index ?? text.length;
  }

  addText(lexer, text.slice(start, end), false);
  lexer.at = end + 1;
};

// Outside of a string, where `$'` starts one.
const readBareDollar = (lexer: Lexer): void => {
  if (lexer.text.startsWith(ANSI_STRING_START, lexer.at)) {
    readAnsiString(lexer);
  } else {
    readDollar(lexer);
  }
};

// A backslash and the character that it protects.
const readEscape = (lexer: Lexer, isKept: boolean): void => {
  const continuation = lengthAt(lexer, CONTINUATION_RE);

  if (continuation === 0) {
    const next = lexer.text.charAt(lexer.at + 1);
    addText(lexer, isKept || next === "" ? `\\${next}` : next, false);
    lexer.at += 2;
  } else {
    lexer.at += continuation;
  }
};

const readApostrophes = (lexer: Lexer): void => {
  const end = lexer.text.indexOf("'", lexer.at + 1);
  const stop = end === -1 ? lexer.text.length : end;

  addText(lexer, lexer.text.slice(lexer.at + 1, stop), false);
  lexer.at = stop + 1;
};

const openString = (lexer: Lexer): void => {
  addText(lexer, "", false);
  lexer.at += 1;
  lexer.frames.push({ kind: "string" });
};

const readInString = (lexer: Lexer, { kind }: QuotedFrame): void => {
  const plain = lengthAt(lexer, PLAIN_IN_STRING_RE);

  if (plain > 0) {
    addText(lexer, lexer.text.slice(lexer.at, lexer.at + plain), false);
    lexer.at += plain;

    return;
  }

  switch (lexer.text[lexer.at]) {
    case '"': {
      lexer.at += 1;

      if (kind === "string") {
        lexer.frames.pop();
      }

      break;
    }

    case "$": {
      readDollar(lexer);
      break;
    }

    case "`": {
      openOutput(lexer, "`", 1);
      break;
    }

    default: {
      readEscape(lexer, !STRING_ESCAPES.has(lexer.text.charAt(lexer.at + 1)));
    }
  }
};

const PLAIN_RES: Record<TextKind, RegExp> = {
  arithmetic: PLAIN_IN_BRACKETS_RE,
  array: PLAIN_IN_ARRAY_RE,
  default: PLAIN_IN_DEFAULT_RE,
  group: PLAIN_IN_BRACKETS_RE,
  parameter: PLAIN_IN_PARAMETER_RE,
};

// Only a `#` at the start of a word opens a comment. A shell takes the text between two
// backticks out before it reads it, so the comment ends at the second one.
const skipComment = (lexer: Lexer): void => {
  if (lexer.text[lexer.at] === "#") {
    const start = lexer.at;

    lexer.at += lengthAt(
      lexer,
      lexer.backticks > 0 ? COMMENT_IN_BACKTICKS_RE : COMMENT_RE
    );
    lexer.comments.push({ end: lexer.at, start });
  }
};

// Up to the next word of an array, with the comment in front of it.
const skipArrayBlanks = (lexer: Lexer): void => {
  addWritten(lexer, lengthAt(lexer, JOINED_BLANKS_RE));
  skipComment(lexer);
};

// The text of a `${ }`, of an arithmetic `(( ))`, or of the brackets in
// `a=(b c)` and `@(b|c)`. Nothing in it joins two commands.
const readInText = (lexer: Lexer, frame: TextFrame): void => {
  const plain = lengthAt(lexer, PLAIN_RES[frame.kind]);

  if (plain > 0) {
    addWritten(lexer, plain);

    return;
  }

  const char = lexer.text.charAt(lexer.at);

  if (frame.kind === "array" && BLANK_RE.test(char)) {
    skipArrayBlanks(lexer);

    return;
  }

  switch (char) {
    case '"': {
      openString(lexer);
      break;
    }

    case "$": {
      if (frame.kind === "default") {
        readDollar(lexer);
      } else {
        readBareDollar(lexer);
      }

      break;
    }

    case "'": {
      if (lexer.at < lexer.lastApostrophe) {
        readApostrophes(lexer);
      } else {
        addWritten(lexer, 1);
      }

      break;
    }

    case "(": {
      frame.depth += 1;
      addWritten(lexer, 1);
      break;
    }

    case "\\": {
      readEscape(lexer, false);
      break;
    }

    case "`": {
      openOutput(lexer, "`", 1);
      break;
    }

    default: {
      addWritten(lexer, 1);
      frame.depth -= 1;

      if (frame.depth === 0) {
        lexer.frames.pop();
      }
    }
  }
};

const HEREDOC_REDIRECTS = new Map<string, Redirect>([
  ["<<", "heredoc"],
  ["<<-", "tabbed heredoc"],
]);

const readRedirect = (lexer: Lexer, char: string, length: number): void => {
  const frame = currentCommand(lexer);
  const operator = lexer.text.slice(lexer.at, lexer.at + length);

  if (
    frame.word !== null &&
    frame.word.isBare &&
    DESCRIPTOR_RE.test(frame.word.text)
  ) {
    frame.word = null;
  }

  endWord(lexer);
  lexer.at += length;

  if (lexer.text[lexer.at] === "(" && char !== "&") {
    openOutput(lexer, ")", 1);
  } else {
    frame.redirect = HEREDOC_REDIRECTS.get(operator) ?? "file";
  }
};

// `a=(b c)` and `@(b|c)`. A `!` in front of a command turns its result around.
const opensGroup = (
  { last, text }: PartialWord,
  wordsBefore: number
): boolean => {
  if (last === "=") {
    return ARRAY_START_RE.test(text);
  }

  const isNegation = last === "!" && text.length === 1 && wordsBefore === 0;

  return PATTERN_STARTS.has(last) && !isNegation;
};

// `((i <<= 1))` and `for ((i = 1; i < 9; i <<= 1))`.
const startsArithmetic = ({ words }: CommandFrame): boolean =>
  words.length === 0 || (words.length === 1 && words[0] === "for");

const readOpenBracket = (lexer: Lexer): void => {
  const frame = currentCommand(lexer);
  const { word } = frame;

  if (word?.isBare === true && opensGroup(word, frame.words.length)) {
    const isArray = word.last === "=";
    openText(lexer, isArray ? "array" : "group", 1, 1);

    if (isArray) {
      skipArrayBlanks(lexer);
    }

    return;
  }

  const empty = lengthAt(lexer, EMPTY_BRACKETS_RE);
  endWord(lexer);

  if (empty > 0 && frame.words.length === 1) {
    frame.patterns = [];
    frame.words = [];
    lexer.at += empty;
    lexer.hasFunction = true;
  } else if (startsArithmetic(frame) && isArithmetic(lexer, lexer.at)) {
    openText(lexer, "arithmetic", 2, 2);
  } else {
    endCommand(lexer);
    lexer.at += 1;
    openCommand(lexer, ")");
  }
};

const readCloseBracket = (lexer: Lexer): void => {
  const frame = currentCommand(lexer);
  lexer.at += 1;

  if (frame.close === ")" && frame.cases.at(-1) !== "body") {
    closeCommand(lexer);
  } else {
    endCommand(lexer);
  }
};

const readSemicolon = (lexer: Lexer): void => {
  const frame = currentCommand(lexer);
  const caseBreak = lengthAt(lexer, CASE_BREAK_RE);
  endCommand(lexer);
  lexer.at += caseBreak || 1;

  if (caseBreak > 0 && frame.cases.at(-1) === "body") {
    frame.cases[frame.cases.length - 1] = "pattern";
    lexer.events.push(BRANCH);
  }
};

const readAmpersandOrBar = (lexer: Lexer, char: string): void => {
  const next = lexer.text.charAt(lexer.at + 1);
  endCommand(lexer);

  if (next === char) {
    lexer.at += 2;
  } else if (char === "&") {
    lexer.events.push(BACKGROUND);
    lexer.at += 1;
  } else {
    lexer.events.push(PIPE);
    lexer.at += next === "&" ? 2 : 1;
  }
};

// The characters between two patterns of a `case`, up to the `)` behind the
// last one.
const readInPattern = (lexer: Lexer, frame: CommandFrame): void => {
  endWord(lexer);

  if (lexer.text[lexer.at] === ")") {
    frame.cases[frame.cases.length - 1] = "body";
  }

  lexer.at += 1;
};

const readOperator = (lexer: Lexer, char: string): void => {
  const frame = currentCommand(lexer);

  // `[[ a =~ ^(b|c)$ ]]`: these are characters of a test.
  if (frame.isTest && char !== ";" && frame.word?.text !== TEST_END) {
    addWritten(lexer, 1);

    return;
  }

  // `esac` may stand right in front of the operator that follows it.
  if (frame.cases.at(-1) === "pattern") {
    const isEnd = frame.word?.text === CASE_END;

    if (char === "(" || (!isEnd && (char === ")" || char === "|"))) {
      readInPattern(lexer, frame);

      return;
    }

    endWord(lexer);
  }

  const redirect = lengthAt(lexer, REDIRECT_RE);

  if (redirect > 0) {
    readRedirect(lexer, char, redirect);

    return;
  }

  switch (char) {
    case "(": {
      readOpenBracket(lexer);
      break;
    }

    case ")": {
      readCloseBracket(lexer);
      break;
    }

    case ";": {
      readSemicolon(lexer);
      break;
    }

    default: {
      readAmpersandOrBar(lexer, char);
    }
  }
};

// No line holds a line break, so this keeps them apart from the lines as written.
const withoutTabs = (line: string): string => `\n${line.replace(/^\t+/u, "")}`;

const findLastLines = (text: string): Map<string, number> => {
  const lines = new Map<string, number>();
  let at = 0;

  for (const rawLine of text.split("\n")) {
    const line = withoutLineEnd(rawLine);
    lines.set(line, at);
    lines.set(withoutTabs(line), at);
    at += rawLine.length + 1;
  }

  return lines;
};

// A `<<` that no line closes is most likely something else, such as the shift in
// `a[1<<2]=b`, so it hides nothing.
const isClosed = (lexer: Lexer, { name, stripTabs }: Heredoc): boolean => {
  lexer.lastLines ??= findLastLines(lexer.text);

  const last = lexer.lastLines.get(stripTabs ? withoutTabs(name) : name);

  return last !== undefined && last >= lexer.at;
};

// Whether a shell joins the line with the next one.
const isContinued = (line: string): boolean => {
  let start = line.length;

  while (line[start - 1] === "\\") {
    start -= 1;
  }

  return (line.length - start) % 2 === 1;
};

// How much of the name that closes the heredoc is said up to this line, when the
// continued lines in front of it said the first `said` characters. Only the new part
// is compared, so a long name on many lines takes linear time.
const readEnd = (
  line: string,
  { name, stripTabs }: Heredoc,
  said: number
): number | undefined => {
  const text = said === 0 && stripTabs ? line.replace(/^\t+/u, "") : line;

  return name.startsWith(text, said) ? said + text.length : undefined;
};

// A body inside of another one ends with it.
const skipHeredoc = (lexer: Lexer, heredoc: Heredoc): void => {
  const { text } = lexer;
  const limit = lexer.bodies.at(-1)?.end ?? text.length;
  let said: number | undefined = 0;
  let isOpen = true;

  while (isOpen && lexer.at < limit) {
    const lineBreak = text.indexOf("\n", lexer.at);
    const end = lineBreak === -1 ? text.length : lineBreak;
    const line = withoutLineEnd(text.slice(lexer.at, end));
    const isJoined = !heredoc.isQuoted && isContinued(line);
    lexer.at = end + 1;

    if (said !== undefined) {
      said = readEnd(isJoined ? line.slice(0, -1) : line, heredoc, said);
    }

    if (!isJoined) {
      isOpen = said !== heredoc.name.length;
      said = 0;
    }
  }
};

const HAS_OUTPUT_RE = /\$\(|`/u;

// Each body in a body is looked through once more for its end, so a limit keeps the time
// in line with the length of the script.
const MAX_BODY_DEPTH = 8;

const openBodies = (lexer: Lexer, bodies: readonly Span[]): void => {
  const depth = (lexer.bodies.at(-1)?.depth ?? 0) + 1;

  if (depth > MAX_BODY_DEPTH) {
    return;
  }

  for (const { end, start } of bodies.toReversed()) {
    if (HAS_OUTPUT_RE.test(lexer.text.slice(start, end))) {
      const body: BodyFrame = { depth, end, kind: "body", next: lexer.at };

      lexer.bodies.push(body);
      lexer.frames.push(body);
      // It takes the text of the body, which is no word of a command.
      lexer.commands.push(createCommandFrame(""));
      lexer.at = start;
    }
  }
};

// What is still open in a body ends with it.
const closeBody = (lexer: Lexer, body: BodyFrame): void => {
  while (lexer.frames.at(-1) !== body) {
    if (lexer.frames.at(-1)?.kind === "command") {
      closeCommand(lexer);
    } else {
      lexer.frames.pop();
    }
  }

  lexer.bodies.pop();
  lexer.frames.pop();
  lexer.commands.pop();
  lexer.heredocs = [];
  lexer.at = body.next;
};

// The body of a heredoc is a text, unless a shell runs it.
const skipHeredocs = (lexer: Lexer): void => {
  const { heredocs } = lexer;
  const bodies: Span[] = [];
  let reader: string[] | undefined;

  lexer.heredocs = [];

  for (const heredoc of heredocs) {
    if (heredoc.words !== reader && lexer.runsStdin(heredoc.words)) {
      break;
    }

    reader = heredoc.words;

    if (isClosed(lexer, heredoc)) {
      const start = lexer.at;
      skipHeredoc(lexer, heredoc);

      if (!heredoc.isQuoted) {
        bodies.push({ end: Math.min(lexer.at, lexer.text.length), start });
      }
    }
  }

  openBodies(lexer, bodies);
};

const readBlank = (lexer: Lexer, char: string): void => {
  // This word can be the `]]` that ends a test, or the `[[` that starts it.
  endWord(lexer);
  lexer.at += 1;

  if (char === "\n" && !currentCommand(lexer).isTest) {
    endCommand(lexer);
    skipHeredocs(lexer);
  }
};

const readBacktick = (lexer: Lexer): void => {
  if (currentCommand(lexer).close === "`") {
    lexer.at += 1;
    closeCommand(lexer);
  } else {
    openOutput(lexer, "`", 1);
  }
};

const readHash = (lexer: Lexer): void => {
  const frame = currentCommand(lexer);

  if (frame.word === null) {
    skipComment(lexer);
  } else {
    addWritten(lexer, 1);
  }
};

const readInCommand = (lexer: Lexer): void => {
  const plain = lengthAt(lexer, PLAIN_RE);

  if (plain > 0) {
    addWritten(lexer, plain);

    return;
  }

  const char = lexer.text.charAt(lexer.at);

  switch (char) {
    case '"': {
      openString(lexer);
      break;
    }

    case "#": {
      readHash(lexer);
      break;
    }

    case "$": {
      readBareDollar(lexer);
      break;
    }

    case "'": {
      readApostrophes(lexer);
      break;
    }

    case "\\": {
      readEscape(lexer, false);
      break;
    }

    case "`": {
      readBacktick(lexer);
      break;
    }

    default: {
      if (BLANK_RE.test(char)) {
        readBlank(lexer, char);
      } else {
        readOperator(lexer, char);
      }
    }
  }
};

const readNext = (lexer: Lexer): void => {
  const body = lexer.bodies.at(-1);
  const frame = lexer.frames.at(-1);

  if (body !== undefined && lexer.at >= body.end) {
    closeBody(lexer, body);
  } else if (frame === undefined || frame.kind === "command") {
    readInCommand(lexer);
  } else if (frame.kind === "string" || frame.kind === "body") {
    readInString(lexer, frame);
  } else {
    readInText(lexer, frame);
  }
};

const runsNothing: RunsStdin = () => false;

export const readShellScript = (
  text: string,
  runsStdin = runsNothing
): ShellScript => {
  const script = createCommandFrame("");

  const lexer: Lexer = {
    at: 0,
    backticks: 0,
    bodies: [],
    commands: [script],
    comments: [],
    events: [],
    frames: [script],
    hasFunction: false,
    heredocs: [],
    lastApostrophe: text.lastIndexOf("'"),
    lastCaseEnd: text.lastIndexOf(CASE_END),
    runsStdin,
    script,
    text,
  };

  while (lexer.at < text.length || lexer.bodies.length > 0) {
    readNext(lexer);
  }

  while (lexer.commands.length > 1) {
    closeCommand(lexer);
  }

  endCommand(lexer);

  return {
    comments: lexer.comments,
    events: lexer.events,
    hasFunction: lexer.hasFunction,
  };
};
