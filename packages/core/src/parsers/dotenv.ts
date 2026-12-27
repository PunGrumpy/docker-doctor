// Reads a `.env` file as compose-go's dotenv parser does
// (compose-spec/compose-go, dotenv/parser.go). Compose interpolates a value
// that is unquoted or in double quotes with the caller's environment first,
// so such a value that names a variable is unknown to a static scan and is
// left out. So is a key with no value, which Compose takes from that
// environment. A line with an empty key is skipped, as Compose v5.6.0 does.
//
// A malformed file stops Compose. The error names the line but never quotes
// it, as a `.env` file holds secrets.

import { ParseError } from "../errors";

const COMMENT = "#";
const EXPORT = "export";
const EXPORT_PREFIX = /export[\t\n\f\r ]+/uy;
const KEY_END = /[=:\n]/gu;
const KEY_TEXT = /^[\p{L}\p{N}_.[\]\t\v\f\r \u0085\u00A0-]*$/u;
const LEADING_SPACE = /[\t\v\f\r \u0085\u00A0]*/uy;
const NON_SPACE = /\S/gu;
const ESCAPE_SEQUENCE = /\\(?:[abcfnrtv$"\\]|0\d{0,3})/gu;

const ESCAPES = new Map([
  ['\\"', '"'],
  ["\\\\", "\\"],
  ["\\a", "\u0007"],
  ["\\b", "\b"],
  ["\\f", "\f"],
  ["\\n", "\n"],
  ["\\r", "\r"],
  ["\\t", "\t"],
  ["\\v", "\v"],
]);

const OCTAL = 8;

// Go's `strconv.UnquoteChar` reads exactly three octal digits up to 0377.
const OCTAL_ESCAPE = /^\\[0-3][0-7]{2}$/u;

// compose-go's `expandEscapes`: `\$` becomes the escaped dollar `$$`, `\0`
// drops its `0`, and a sequence Go cannot unquote stays as it is then.
const expandEscape = (match: string): string => {
  if (match === "\\$") {
    return "$$";
  }

  const sequence = match.startsWith("\\0") ? `\\${match.slice(2)}` : match;

  if (OCTAL_ESCAPE.test(sequence)) {
    return String.fromCodePoint(Number.parseInt(sequence.slice(1), OCTAL));
  }

  return ESCAPES.get(sequence) ?? sequence;
};

// `$$` is one literal `$`, and so is a `$` that starts no variable name.
const DOLLAR = /\$(?:[$A-Za-z_{])?/gu;

// The value once compose-go interpolates it, or undefined when it names a
// variable, which only the caller's environment can resolve.
const withLiteralDollars = (value: string): string | undefined => {
  let namesVariable = false;

  const resolved = value.replace(DOLLAR, (match) => {
    if (match.length === 1 || match === "$$") {
      return "$";
    }

    namesVariable = true;

    return match;
  });

  return namesVariable ? undefined : resolved;
};

// The parser keeps its place as an index into the file, so no line copies
// the rest of it.
interface Cursor {
  text: string;
  at: number;
  file: string;
  line: number;
}

const malformed = ({ file, line }: Cursor, problem: string): ParseError =>
  new ParseError({ file, message: `line ${line}: ${problem}` });

const countLines = (text: string, from: number, to: number): number => {
  let count = 0;

  for (
    let newline = text.indexOf("\n", from);
    newline !== -1 && newline < to;
    newline = text.indexOf("\n", newline + 1)
  ) {
    count += 1;
  }

  return count;
};

// The first match of a global or sticky pattern from `from` on.
const matchAt = (
  pattern: RegExp,
  text: string,
  from: number
): RegExpExecArray | null => {
  pattern.lastIndex = from;

  return pattern.exec(text);
};

const skipSpace = (cursor: Cursor): void => {
  cursor.at += matchAt(LEADING_SPACE, cursor.text, cursor.at)?.[0].length ?? 0;
};

// Moves past blank space and comment lines. False at the end of the file.
const toStatement = (cursor: Cursor): boolean => {
  const { text } = cursor;

  for (
    let start = matchAt(NON_SPACE, text, cursor.at)?.index;
    start !== undefined;
    start = matchAt(NON_SPACE, text, cursor.at)?.index
  ) {
    cursor.line += countLines(text, cursor.at, start);
    cursor.at = start;

    if (!text.startsWith(COMMENT, start)) {
      return true;
    }

    const end = text.indexOf("\n", start);
    cursor.at = end === -1 ? text.length : end;
  }

  return false;
};

interface Key {
  key: string;
  // The key stands alone, so Compose reads its value from the environment.
  inherited: boolean;
}

const readKey = (cursor: Cursor): Key => {
  const { text } = cursor;

  if (matchAt(EXPORT_PREFIX, text, cursor.at) !== null) {
    cursor.at += EXPORT.length;
    skipSpace(cursor);
  }

  const terminator = matchAt(KEY_END, text, cursor.at);
  const end = terminator?.index ?? text.length;
  const written = text.slice(cursor.at, end);

  if (!KEY_TEXT.test(written)) {
    throw malformed(cursor, "unexpected character in a key");
  }

  const key = written.trimEnd();

  if (key.includes(" ")) {
    throw malformed(cursor, "key cannot contain a space");
  }

  cursor.at = terminator === null ? end : end + 1;
  skipSpace(cursor);

  return {
    inherited: terminator === null || terminator[0] === "\n",
    key,
  };
};

// A backslash escapes the next character. In single quotes it is kept
// unless it escapes the quote. Returns the text between the quotes as
// written and the index after the closing quote.
const quotedText = (
  text: string,
  open: number
): { value: string; end: number } | undefined => {
  const quote = text.charAt(open);
  const parts: string[] = [];
  let from = open + 1;
  let index = from;

  while (index < text.length) {
    const character = text.charAt(index);

    if (character === quote) {
      parts.push(text.slice(from, index));

      return { end: index + 1, value: parts.join("") };
    }

    if (character === "\\") {
      const next = text.charAt(index + 1);
      parts.push(text.slice(from, index), next === quote ? next : `\\${next}`);
      index += 1;
      from = index + 1;
    }

    index += 1;
  }

  return undefined;
};

// The value, or undefined when it depends on the environment.
const readQuoted = (cursor: Cursor, quote: string): string | undefined => {
  const quoted = quotedText(cursor.text, cursor.at);

  if (quoted === undefined) {
    throw malformed(cursor, "unterminated quoted value");
  }

  cursor.line += countLines(cursor.text, cursor.at, quoted.end);
  cursor.at = quoted.end;

  if (quote === "'") {
    return quoted.value;
  }

  return withLiteralDollars(
    quoted.value.replace(ESCAPE_SEQUENCE, expandEscape)
  );
};

const readUnquoted = (cursor: Cursor): string | undefined => {
  const { text } = cursor;
  const newline = text.indexOf("\n", cursor.at);
  const end = newline === -1 ? text.length : newline;
  const raw = text.slice(cursor.at, end);
  cursor.at = newline === -1 ? end : end + 1;
  cursor.line += 1;

  const comment = raw.indexOf(" #");
  const value = (comment === -1 ? raw : raw.slice(0, comment)).trimEnd();

  return withLiteralDollars(value);
};

/**
 * The variables a `.env` file sets, as Compose reads them for
 * interpolation. A value that depends on the caller's environment is left
 * out. Throws a ParseError on a file Compose would refuse, without quoting
 * it.
 */
export const parseDotEnv = (
  content: string,
  filepath = ".env"
): Map<string, string> => {
  const values = new Map<string, string>();
  const cursor: Cursor = { at: 0, file: filepath, line: 1, text: content };

  while (toStatement(cursor)) {
    const { inherited, key } = readKey(cursor);
    const quote = content.charAt(cursor.at);

    let value: string | undefined;

    if (inherited) {
      cursor.line += 1;
    } else if (quote === '"' || quote === "'") {
      value = readQuoted(cursor, quote);
    } else {
      value = readUnquoted(cursor);
    }

    if (key === "") {
      continue;
    }

    if (value === undefined) {
      values.delete(key);
    } else {
      values.set(key, value);
    }
  }

  return values;
};
