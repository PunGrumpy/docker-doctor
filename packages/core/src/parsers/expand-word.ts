// BuildKit expands the variables of a word and drops its quotes with a small
// lexer of its own. This follows `ProcessWord` in its
// frontend/dockerfile/shell/lex.go. It also keeps apart what the file says from
// what only a build knows, such as an `ARG` that has no default.

import { VARIABLE_NAME_RE } from "./buildkit-words";
import {
  replaceEvery,
  replaceFirst,
  stripPrefix,
  stripSuffix,
} from "./shell-pattern";

export interface Word {
  // A variable that only a build knows stays as written.
  text: string;
  // How much of the text the file settles, from the start.
  known: number;
  // Whether a build with no arguments leaves the word empty.
  isEmpty: boolean;
}

export interface Variable {
  // What a build with no arguments has.
  state: "empty" | "set" | "unset";
  // Undefined when only a build knows the value.
  value?: Word;
}

export interface Scope {
  // Undefined for a variable that nothing declares.
  get: (name: string) => Variable | undefined;
}

// How the lexer keeps the escape characters of a pattern.
interface Mode {
  doublesEscapes: boolean;
  isQuoted: boolean;
  keepsEscapes: boolean;
}

type Modifier = "-" | "+" | "?" | "#" | "%";

const EMPTY_WORD: Word = { isEmpty: true, known: 0, text: "" };
const UNDECLARED: Variable = { state: "unset", value: EMPTY_WORD };

const PLAIN: Mode = {
  doublesEscapes: false,
  isQuoted: false,
  keepsEscapes: false,
};

const PATTERN: Mode = { ...PLAIN, doublesEscapes: true, keepsEscapes: true };

const REPLACEMENT: Mode = { ...PLAIN, keepsEscapes: true };

// Docker caps a name at 255 characters and a tag at 128, so no word that
// matters is this long. Without a limit, a short file of ARGs that each repeat
// the one above it expands until memory runs out.
const MAX_LENGTH = 1024;

// No file nests this deep, and each level is a call.
const MAX_DEPTH = 50;

export const isKnown = ({ known, text }: Word): boolean =>
  known === text.length;

const knownWord = (text: string): Word => ({
  isEmpty: text === "",
  known: text.length,
  text,
});

/** The variable that holds the word, or one that BuildKit fails on for null. */
export const toVariable = (word: Word | null): Variable =>
  word === null
    ? { state: "set" }
    : { state: word.isEmpty ? "empty" : "set", value: word };

// A variable as a word. One that only a build knows stays as written.
const settle = ({ state, value }: Variable, asWritten: Word): Word =>
  value ?? { ...asWritten, isEmpty: state !== "set" };

const join = (left: Word, right: Word): Word => ({
  isEmpty: left.isEmpty && right.isEmpty,
  known: isKnown(left) ? left.known + right.known : left.known,
  text: left.text + right.text,
});

// Text that means the same in every place, up to what may end it.
const PLAIN_TEXT_RE = /[^$'"\\`}/]+/uy;

const isModifier = (char: string): char is Modifier =>
  ["-", "+", "?", "#", "%"].includes(char);

const cutPattern = (
  value: string,
  side: "#" | "%",
  written: string
): string | null => {
  const isLongest = written.startsWith(side);
  const pattern = isLongest ? written.slice(1) : written;
  const strip = side === "#" ? stripPrefix : stripSuffix;

  return strip(value, pattern, isLongest);
};

// Applies a pattern to a value that the file settles. Anything else stays as
// written.
const applyPattern = (
  variable: Variable,
  words: readonly Word[],
  asWritten: Word,
  apply: (value: string) => string | null
): Word | null => {
  const { value } = variable;

  if (value === undefined || !isKnown(value) || !words.every(isKnown)) {
    return { ...asWritten, isEmpty: variable.state !== "set" };
  }

  const text = apply(value.text);

  return text === null ? null : knownWord(text);
};

interface Reference {
  asWritten: Word;
  modifier: Modifier;
  // Whether an empty value counts as none, as in `:-`.
  skipsEmpty: boolean;
  variable: Variable;
  word: Word;
}

// The word behind `-` or `+` says what a build with no arguments uses, so it
// counts even when a build can pass the variable.
const applyModifier = ({
  asWritten,
  modifier,
  skipsEmpty,
  variable,
  word,
}: Reference): Word | null => {
  const { state } = variable;
  const value = settle(variable, asWritten);
  const isMissing = state === "unset" || (skipsEmpty && state === "empty");

  switch (modifier) {
    case "-": {
      return isMissing ? word : value;
    }

    case "+": {
      return isMissing ? EMPTY_WORD : word;
    }

    case "?": {
      return isMissing && variable.value !== undefined ? null : value;
    }

    case "#":
    case "%": {
      return applyPattern(variable, [word], asWritten, (text) =>
        cutPattern(text, modifier, word.text)
      );
    }

    default: {
      return null;
    }
  }
};

// Null stands for a word that BuildKit fails on or that grows past the limit.
class WordReader {
  #at = 0;
  #depth = 0;
  readonly #escapeCharacter: string;
  readonly #scope: Scope;
  readonly #source: string;

  constructor(source: string, scope: Scope, escapeCharacter: string) {
    this.#source = source;
    this.#scope = scope;
    this.#escapeCharacter = escapeCharacter;
  }

  // Reads up to the character that closes the word, and past it.
  readUntil(close: string | null, mode: Mode): Word | null {
    let word = EMPTY_WORD;

    while (this.#at < this.#source.length) {
      if (this.#source[this.#at] === close) {
        this.#at += 1;

        return word;
      }

      const piece = this.#readPiece(mode);

      if (piece === null) {
        return null;
      }

      word = join(word, piece);

      if (word.text.length > MAX_LENGTH) {
        return null;
      }
    }

    return close === null ? word : null;
  }

  #readPiece(mode: Mode): Word | null {
    const char = this.#source[this.#at];

    if (char === "$") {
      return this.#readVariable();
    }

    if (char === this.#escapeCharacter) {
      return knownWord(this.#readEscape(mode));
    }

    if (char === '"' && !mode.isQuoted) {
      this.#at += 1;

      return this.readUntil('"', { ...mode, isQuoted: true });
    }

    return char === "'" && !mode.isQuoted
      ? this.#readSingleQuoted(mode)
      : knownWord(this.#readText());
  }

  // In double quotes an escape character protects only a few others, and stands
  // for itself in front of the rest.
  #readEscape({ isQuoted, keepsEscapes }: Mode): string {
    const kept = keepsEscapes ? this.#escapeCharacter : "";
    this.#at += 1;

    const next = this.#source.charAt(this.#at);
    const isPlain = ![`"`, "$", this.#escapeCharacter].includes(next);

    return (
      kept + (isQuoted && isPlain ? this.#escapeCharacter : this.#readChar())
    );
  }

  #readSingleQuoted({ doublesEscapes }: Mode): Word | null {
    const end = this.#source.indexOf("'", this.#at + 1);

    if (end === -1) {
      return null;
    }

    const text = this.#source.slice(this.#at + 1, end);
    this.#at = end + 1;

    return knownWord(
      doublesEscapes
        ? text.replaceAll(
            this.#escapeCharacter,
            this.#escapeCharacter + this.#escapeCharacter
          )
        : text
    );
  }

  #readVariable(): Word | null {
    const start = this.#at;
    this.#at += 1;

    if (this.#source[this.#at] === "{") {
      this.#at += 1;
      this.#depth += 1;

      const word = this.#depth > MAX_DEPTH ? null : this.#readBraced(start);

      this.#depth -= 1;

      return word;
    }

    const name = this.#read(VARIABLE_NAME_RE);

    return name === ""
      ? knownWord("$")
      : settle(this.#scope.get(name) ?? UNDECLARED, this.#writtenFrom(start));
  }

  #readBraced(start: number): Word | null {
    if (["", ":", "{", "}"].includes(this.#source.charAt(this.#at))) {
      return null;
    }

    const name = this.#read(VARIABLE_NAME_RE);
    const variable = this.#scope.get(name) ?? UNDECLARED;
    const first = this.#readChar();

    if (first === "}") {
      return settle(variable, this.#writtenFrom(start));
    }

    if (first === "/") {
      return this.#readReplacement(variable, start);
    }

    const skipsEmpty = first === ":";
    const modifier = skipsEmpty ? this.#readChar() : first;
    const isPattern = modifier === "#" || modifier === "%";

    if (!isModifier(modifier) || (skipsEmpty && isPattern)) {
      return null;
    }

    const word = this.readUntil("}", isPattern ? PATTERN : PLAIN);

    return word === null
      ? null
      : applyModifier({
          asWritten: this.#writtenFrom(start),
          modifier,
          skipsEmpty,
          variable,
          word,
        });
  }

  #readReplacement(variable: Variable, start: number): Word | null {
    const isEvery = this.#source[this.#at] === "/";
    this.#at += isEvery ? 1 : 0;

    const pattern = this.readUntil("/", PATTERN);
    const text = pattern && this.readUntil("}", REPLACEMENT);

    if (pattern === null || text === null) {
      return null;
    }

    return applyPattern(
      variable,
      [pattern, text],
      this.#writtenFrom(start),
      (value) =>
        isEvery
          ? replaceEvery(value, pattern.text, text.text, MAX_LENGTH)
          : replaceFirst(value, pattern.text, text.text)
    );
  }

  #writtenFrom(start: number): Word {
    return {
      isEmpty: false,
      known: 0,
      text: this.#source.slice(start, this.#at),
    };
  }

  // What a sticky pattern finds here, or nothing.
  #read(pattern: RegExp): string {
    pattern.lastIndex = this.#at;

    const [text = ""] = pattern.exec(this.#source) ?? [];
    this.#at += text.length;

    return text;
  }

  #readChar(): string {
    const code = this.#source.codePointAt(this.#at);
    const char = code === undefined ? "" : String.fromCodePoint(code);
    this.#at += char.length;

    return char;
  }

  #readText(): string {
    return this.#read(PLAIN_TEXT_RE) || this.#readChar();
  }
}

/**
 * The word as BuildKit reads it: without its quotes and escape characters, and
 * with the value of each variable. Null when BuildKit fails on the word, as on
 * a quote that never closes, and when it is too long to matter.
 */
export const expandWord = (
  source: string,
  scope: Scope,
  escapeCharacter: string
): Word | null =>
  new WordReader(source, scope, escapeCharacter).readUntil(null, PLAIN);
