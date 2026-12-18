// Reads a `.env` file as compose-go's dotenv parser does
// (compose-spec/compose-go, dotenv/parser.go). Compose interpolates a value
// that is unquoted or in double quotes with the caller's environment first,
// so such a value that names a variable is unknown to a static scan and is
// left out. So is a key with no value, which Compose takes from that
// environment. A line with an empty key is skipped, as Compose v5.6.0 does.
//
// A malformed file stops Compose. The error names the line but never quotes
// it, as a `.env` file holds secrets.

const COMMENT = "#";
const EXPORT_PREFIX = /^export[\t\n\f\r ]+/u;
const KEY_END = /[=:\n]/u;
const KEY_TEXT = /^[\p{L}\p{N}_.[\]\t\v\f\r \u0085\u00A0-]*$/u;
const LEADING_SPACE = /^[\t\v\f\r \u0085\u00A0]+/u;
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

interface Cursor {
  rest: string;
  line: number;
}

const countLines = (text: string): number => text.split("\n").length - 1;

// Moves past blank space and comment lines. False at the end of the file.
const toStatement = (cursor: Cursor): boolean => {
  for (
    let start = cursor.rest.search(/\S/u);
    start !== -1;
    start = cursor.rest.search(/\S/u)
  ) {
    cursor.line += countLines(cursor.rest.slice(0, start));
    cursor.rest = cursor.rest.slice(start);

    if (!cursor.rest.startsWith(COMMENT)) {
      return true;
    }

    const end = cursor.rest.indexOf("\n");
    cursor.rest = end === -1 ? "" : cursor.rest.slice(end);
  }

  return false;
};

interface Key {
  key: string;
  // The key stands alone, so Compose reads its value from the environment.
  inherited: boolean;
}

const readKey = (cursor: Cursor): Key => {
  const exported = EXPORT_PREFIX.exec(cursor.rest)?.[0];

  const source =
    exported === undefined
      ? cursor.rest
      : cursor.rest.slice("export".length).replace(LEADING_SPACE, "");

  const terminator = KEY_END.exec(source);
  const end = terminator?.index ?? source.length;
  const text = source.slice(0, end);

  if (!KEY_TEXT.test(text)) {
    throw new Error(`line ${cursor.line}: unexpected character in a key`);
  }

  const key = text.trimEnd();

  if (key.includes(" ")) {
    throw new Error(`line ${cursor.line}: key cannot contain a space`);
  }

  cursor.rest = source
    .slice(terminator === null ? end : end + 1)
    .replace(LEADING_SPACE, "");

  return {
    inherited: terminator === null || terminator[0] === "\n",
    key,
  };
};

// A backslash escapes the next character. In single quotes it is kept
// unless it escapes the quote. Returns the text between the quotes as
// written and the length it took.
const quotedText = (
  text: string,
  quote: string
): { value: string; length: number } | undefined => {
  let value = "";
  let escaped = false;

  for (let index = 1; index < text.length; index += 1) {
    const character = text.charAt(index);

    if (escaped) {
      value += character === quote ? character : `\\${character}`;
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === quote) {
      return { length: index + 1, value };
    } else {
      value += character;
    }
  }

  return undefined;
};

// The value, or undefined when it depends on the environment.
const readQuoted = (cursor: Cursor, quote: string): string | undefined => {
  const quoted = quotedText(cursor.rest, quote);

  if (quoted === undefined) {
    throw new Error(`line ${cursor.line}: unterminated quoted value`);
  }

  cursor.line += countLines(cursor.rest.slice(0, quoted.length));
  cursor.rest = cursor.rest.slice(quoted.length);

  if (quote === "'") {
    return quoted.value;
  }

  return withLiteralDollars(
    quoted.value.replace(ESCAPE_SEQUENCE, expandEscape)
  );
};

const readUnquoted = (cursor: Cursor): string | undefined => {
  const end = cursor.rest.indexOf("\n");
  const raw = end === -1 ? cursor.rest : cursor.rest.slice(0, end);
  cursor.rest = end === -1 ? "" : cursor.rest.slice(end + 1);
  cursor.line += 1;

  const comment = raw.indexOf(" #");
  const value = (comment === -1 ? raw : raw.slice(0, comment)).trimEnd();

  return withLiteralDollars(value);
};

/**
 * The variables a `.env` file sets, as Compose reads them for
 * interpolation. A value that depends on the caller's environment is left
 * out. Throws on a file Compose would refuse, without quoting it.
 */
export const parseDotEnv = (content: string): Map<string, string> => {
  const values = new Map<string, string>();
  const cursor: Cursor = { line: 1, rest: content };

  while (toStatement(cursor)) {
    const { inherited, key } = readKey(cursor);
    const quote = cursor.rest.charAt(0);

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
