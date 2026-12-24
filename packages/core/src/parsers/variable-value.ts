/** What stands in a value for a variable that the file gives no value. */
export const UNKNOWN = "\u0000";

/** Where a part of a text starts and ends. */
export interface TextPlace {
  end: number;
  start: number;
}

/** A value as the container gets it. */
export interface VariableValue {
  /** The length of the file's text. */
  length: number;
  /** The place in the file's text that a part of the value comes from. */
  locate: (place: TextPlace) => TextPlace;
  /** The variables whose value is a part of the text. */
  names: ReadonlySet<string>;
  text: string;
}

export type Lookup = (name: string) => string | undefined;

interface Dialect {
  /** Reads the character at `at` when it is none, and returns where to go on. */
  readMark: (reading: Reading, at: number) => number | null;
}

// A part of a value. Its characters stand one by one in the file's text, or all of them
// come from the same place, as those of a variable do.
interface Piece extends TextPlace {
  isPlain: boolean;
  text: string;
}

interface OpenPart {
  closing: '"' | "}";
  /** How many pieces stood in front of the part. */
  length: number;
  name: string;
  operator: string;
  /** Where the part starts in the text. */
  start: number;
}

interface ReadingOptions {
  /** Whether the word of `${NAME:+word}` stays when NAME is not known. */
  keepsAlternatives?: boolean;
  lookup?: Lookup;
}

interface Reading extends ReadingOptions {
  /** How many characters of variables may still be put in. */
  budget: number;
  names: Set<string>;
  open: OpenPart[];
  pieces: Piece[];
  text: string;
}

const keep = (
  { pieces }: Reading,
  text: string,
  start: number,
  end: number
): void => {
  pieces.push({ end, isPlain: false, start, text });
};

const keepPlain = (
  { pieces, text }: Reading,
  start: number,
  end: number
): void => {
  if (end > start) {
    pieces.push({ end, isPlain: true, start, text: text.slice(start, end) });
  }
};

// Reads places in the value as places in the file's text.
const createLocator = (pieces: readonly Piece[]): VariableValue["locate"] => {
  const starts: number[] = [];
  const ends: number[] = [];

  return ({ end, start }) => {
    if (starts.length === 0) {
      for (const piece of pieces) {
        for (let index = 0; index < piece.text.length; index += 1) {
          const at = piece.start + index;

          starts.push(piece.isPlain ? at : piece.start);
          ends.push(piece.isPlain ? at + 1 : piece.end);
        }
      }
    }

    return { end: ends[end - 1], start: starts[start] };
  };
};

// A value with many references would otherwise grow with the length of each.
const MAX_SUBSTITUTED = 1024;

// The value of a variable at the place of its reference.
const keepVariable = (
  reading: Reading,
  name: string,
  start: number,
  end: number
): void => {
  const value = reading.lookup?.(name) ?? "";
  const isKnown = value !== "" && value.length <= reading.budget;

  if (isKnown) {
    reading.budget -= value.length;
    reading.names.add(name);
  }

  keep(reading, isKnown ? value : UNKNOWN, start, end);
};

const usesWord = (
  { keepsAlternatives }: Reading,
  operator: string,
  value: string | undefined
): boolean => {
  switch (operator) {
    case "-": {
      return value === undefined;
    }

    case ":-": {
      return value === undefined || value === "";
    }

    case "+": {
      return keepsAlternatives === true || value !== undefined;
    }

    case ":+": {
      return (
        keepsAlternatives === true || (value !== undefined && value !== "")
      );
    }

    default: {
      return false;
    }
  }
};

// Leaves the word of `${NAME:-word}` when it is used, and else the variable.
const closeVariable = (
  reading: Reading,
  { length, name, operator, start }: OpenPart,
  end: number
): void => {
  const value = reading.lookup?.(name);
  const isEmpty = reading.pieces.length === length;

  if (usesWord(reading, operator, value) && !isEmpty) {
    return;
  }

  // The word of a pattern, as in `${NAME#word}`, changes the value.
  const isChanged = operator === "" && !isEmpty;
  const isVariable = !(isChanged || operator.endsWith("+"));

  reading.pieces.length = length;
  keepVariable(reading, isVariable ? name : "", start, end);
};

const NAME_CHARACTERS_RE = /\w*/uy;
const OPERATOR_RE = /(?::?[-+?])?/uy;
const NAME_RE = /(?:[A-Za-z_]\w*)?/uy;

const NO_MATCH = 0;

// Where the match at `at` ends. A value can hold a reference every few characters, so
// this makes no match object.
const endOfMatch = (regex: RegExp, text: string, at: number): number => {
  regex.lastIndex = at;
  regex.test(text);

  return regex.lastIndex;
};

const WORD_CHARACTER_RE = /[A-Za-z0-9]/u;
const CAPITAL_NAME_RE = /^[A-Z_][A-Z0-9_]+$/u;

// Whether an unknown name without capitals follows a letter or digit.
const isGlued = ({ lookup, pieces }: Reading, name: string): boolean =>
  WORD_CHARACTER_RE.test(pieces.at(-1)?.text.at(-1) ?? "") &&
  !CAPITAL_NAME_RE.test(name) &&
  lookup?.(name) === undefined;

// Reads the `$` at `at` as both files do.
const readVariable = (reading: Reading, at: number): number => {
  const { open, pieces, text } = reading;

  if (text[at + 1] === "{") {
    const nameEnd = endOfMatch(NAME_CHARACTERS_RE, text, at + 2);
    const end = endOfMatch(OPERATOR_RE, text, nameEnd);

    open.push({
      closing: "}",
      length: pieces.length,
      name: text.slice(at + 2, nameEnd),
      operator: text.slice(nameEnd, end),
      start: at,
    });

    return end;
  }

  const end = endOfMatch(NAME_RE, text, at + 1);
  const name = text.slice(at + 1, end);

  if (name === "") {
    keepPlain(reading, at, at + 1);

    return end;
  }

  // The `$` in `pa$word` is more likely one that nobody escaped than a reference.
  if (isGlued(reading, name)) {
    keep(reading, "$", at, at + 1);

    return at + 1;
  }

  keepVariable(reading, name, at, end);

  return end;
};

// What neither file reads as a mark.
const PLAIN_RUN_RE = /[^$}"'\\`]*/uy;

const readValue = (
  text: string,
  { readMark }: Dialect,
  { keepsAlternatives = false, lookup }: ReadingOptions = {}
): VariableValue => {
  const reading: Reading = {
    budget: MAX_SUBSTITUTED,
    keepsAlternatives,
    lookup,
    names: new Set(),
    open: [],
    pieces: [],
    text,
  };

  let at = 0;

  while (at < text.length) {
    const runEnd = endOfMatch(PLAIN_RUN_RE, text, at);

    keepPlain(reading, at, runEnd);
    at = runEnd;

    if (at === text.length) {
      break;
    }

    const part = reading.open.at(-1);
    const next = readMark(reading, at);

    if (next !== null) {
      at = next;
    } else if (text[at] === "$") {
      at = readVariable(reading, at);
    } else {
      if (text[at] === "}" && part?.closing === "}") {
        reading.open.pop();
        closeVariable(reading, part, at + 1);
      } else {
        keepPlain(reading, at, at + 1);
      }

      at += 1;
    }
  }

  // Docker and Compose refuse a `${` that nothing closes.
  const unclosed = reading.open.find(({ closing }) => closing === "}");

  if (unclosed !== undefined) {
    reading.pieces.length = unclosed.length;
    keep(reading, UNKNOWN, unclosed.start, text.length);
  }

  const { names, pieces } = reading;

  return {
    length: text.length,
    locate: createLocator(pieces),
    names,
    text: pieces.map((piece) => piece.text).join(""),
  };
};

const COMPOSE: Dialect = {
  readMark: (reading, at) => {
    if (!reading.text.startsWith("$$", at)) {
      return null;
    }

    keep(reading, "$", at, at + 2);

    return at + 2;
  },
};

/** A value of a Compose file, where `$$` stands for one `$`. */
export const readComposeValue = (text: string): VariableValue =>
  readValue(text, COMPOSE);

/**
 * The same for the mask. The rules read the file with its `.env`, which can set the
 * variable of a `${NAME:+word}`, so the word stays.
 */
export const readComposeText = (text: string): VariableValue =>
  readValue(text, COMPOSE, { keepsAlternatives: true });

// BuildKit gives `$1` and `$@` no value. It drops `$$` too, and who writes
// `$$NAME` means a reference that the shell reads.
const NAMELESS_VARIABLE_RE = /\$(?:\$(?:\{\w+\}|\w+)?|\d+|[@*#?!-])/uy;

// A reference that quotes or an escape keep for the shell, such as the one in
// `ENV START='app --password=$PW'`. It stands where a value does.
const DEFERRED_VARIABLE_RE = /\$(?:[A-Za-z_]\w*|\{\w+\})/uy;
const BEFORE_VALUE_RE = /[\s"'=\\]/u;
const BEHIND_VALUE_RE = /["'\s&;]/u;

const endOfDeferredVariable = (text: string, at: number): number => {
  const end = endOfMatch(DEFERRED_VARIABLE_RE, text, at);
  const before = text[at - 1] ?? " ";
  const behind = text[end] ?? " ";

  const isValue =
    (BEFORE_VALUE_RE.test(before) && BEHIND_VALUE_RE.test(behind)) ||
    (before === ":" && behind === "@");

  return isValue ? end : NO_MATCH;
};

const LITERAL_RUN_RE = /[^$']*/uy;

const readSingleQuoted = (reading: Reading, at: number): number => {
  const { text } = reading;
  let from = at + 1;
  let index = endOfMatch(LITERAL_RUN_RE, text, from);

  while (text[index] === "$") {
    const end = endOfDeferredVariable(text, index);

    if (end !== NO_MATCH) {
      keepPlain(reading, from, index);
      keep(reading, UNKNOWN, index, end);
      from = end;
    }

    index = endOfMatch(LITERAL_RUN_RE, text, Math.max(end, index + 1));
  }

  keepPlain(reading, from, index);

  return index + 1;
};

// No shell runs in an ENV, so `$(cat file)` is no secret but a mistake.
const readNamelessVariable = (reading: Reading, at: number): number | null => {
  const { text } = reading;

  if (text[at + 1] === "(") {
    const close = text.indexOf(")", at);
    const end = close === -1 ? text.length : close + 1;

    keep(reading, UNKNOWN, at, end);

    return end;
  }

  const end = endOfMatch(NAMELESS_VARIABLE_RE, text, at);

  if (end === NO_MATCH) {
    return null;
  }

  keep(reading, UNKNOWN, at, end);

  return end;
};

const createDockerfileDialect = (escapeCharacter: string): Dialect => {
  const escapedInQuotes = new Set(['"', "$", escapeCharacter]);

  const readEscape = (
    reading: Reading,
    at: number,
    isQuoted: boolean
  ): number => {
    const next = reading.text.at(at + 1);

    if (next === undefined) {
      return at + 1;
    }

    if (isQuoted && !escapedInQuotes.has(next)) {
      keep(reading, escapeCharacter, at, at + 1);

      return at + 1;
    }

    const end = endOfDeferredVariable(reading.text, at + 1);

    if (end !== NO_MATCH) {
      keep(reading, UNKNOWN, at, end);

      return end;
    }

    keep(reading, next, at, at + 2);

    return at + 2;
  };

  return {
    readMark: (reading, at) => {
      const { open, pieces, text } = reading;
      const isQuoted = open.at(-1)?.closing === '"';

      switch (text[at]) {
        case escapeCharacter: {
          return readEscape(reading, at, isQuoted);
        }

        case "$": {
          return readNamelessVariable(reading, at);
        }

        case '"': {
          if (isQuoted) {
            open.pop();
          } else {
            open.push({
              closing: '"',
              length: pieces.length,
              name: "",
              operator: "",
              start: at,
            });
          }

          return at + 1;
        }

        case "'": {
          return isQuoted ? null : readSingleQuoted(reading, at);
        }

        default: {
          return null;
        }
      }
    },
  };
};

export interface DockerfileContext {
  escapeCharacter: string;
  /** The value of a variable that the file sets above. */
  lookup?: Lookup;
}

/**
 * A word of an ENV or ARG as BuildKit reads it (`ProcessWord` in its shell/lex.go):
 * without its quotes and escapes, and with each variable at its value or default.
 */
export const readDockerfileValue = (
  text: string,
  { escapeCharacter, lookup }: DockerfileContext
): VariableValue =>
  readValue(text, createDockerfileDialect(escapeCharacter), { lookup });
