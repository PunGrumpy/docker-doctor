import type { YamlText } from "./go-yaml";
import type { YamlToken } from "./yaml-tokens";
import { isClosed, isQuoted, readTokens } from "./yaml-tokens";

const DOCUMENT_MARKERS = new Set(["---", "..."]);
const KEY_INDICATORS = new Set(["-", ":", "?"]);
const BLOCK_HEADER_RE = /^[>|]/u;
const LINE_START_RE = /\n(?<blanks> *)[^ \r\n]/gu;

// Finds a value of the block structure with a line that belongs to the settings
// below it. The value ends at a line that starts no deeper than its key, or
// than the `-` of its list item. The yaml package forgets that column at a
// comment that stands no deeper than the key, and reads on.
class KeyColumn {
  #column = -1;
  #comment: number | null = null;
  // Where the first key or value of the line starts.
  #first: number | null = null;
  #isBlock = false;
  #lineStart = 0;

  // The offset of what made the value too long.
  findCause(token: YamlToken): number | undefined {
    const cause = this.#isTooLong(token)
      ? (this.#comment ?? token.start)
      : undefined;

    this.#follow(token);

    return cause;
  }

  #isTooLong({ bracket, isValue, text }: YamlToken): boolean {
    if (!isValue || bracket !== undefined) {
      return false;
    }

    const lines = this.#isBlock ? `\n${text}` : text;

    for (const { groups } of lines.matchAll(LINE_START_RE)) {
      if ((groups?.blanks ?? "").length <= this.#column) {
        return true;
      }
    }

    return false;
  }

  #follow(token: YamlToken) {
    const { bracket, isValue, start, text } = token;

    if (text.includes("\n")) {
      this.#lineStart = start + text.lastIndexOf("\n") + 1;
      this.#first = null;
    } else if (bracket === undefined && text.trim() !== "") {
      this.#followOnLine(token);
    }

    if (isValue) {
      this.#isBlock = false;
    }
  }

  #followOnLine({ isValue, start, text }: YamlToken) {
    const column = start - this.#lineStart;

    if (!isValue && text.startsWith("#")) {
      if (this.#first === null && column <= this.#column) {
        this.#comment ??= start;
      }
    } else if (!isValue && KEY_INDICATORS.has(text)) {
      this.#column = this.#first ?? column;
      this.#comment = null;
    } else if (!isValue && DOCUMENT_MARKERS.has(text)) {
      this.#column = -1;
      this.#first = 0;
    } else {
      this.#first ??= column;
      this.#isBlock = !isValue && BLOCK_HEADER_RE.test(text);
    }
  }
}

const TAG_END = [/[ \t\r\n]|$/uy];

// go-yaml v3 reads on to the next blank, so commas and square brackets are a
// part of the tag. Behind a comma, a list has the same items either way, but
// for an empty one. A `]` closes nothing there, so go-yaml v3 refuses the file,
// unless the tag takes a `[` as well, as in `[!x],[ b]`, or more of the list, as
// in `[!x]: b]`. It refuses any `}`, and in braces the colon of the next key.
// The colon of `b:c` ends no key, so there `b:c` is the value of the tag.
const TAG_END_IN_BRACKETS = [/\]*(?:\}|,?(?:[ \t\r\n]|$))/uy];

const TAG_END_BEFORE_KEY = [
  /,[ \t\r\n]+(?:#.*[\r\n][ \t\r\n]*)*/uy,
  /\}|[\w.-]+[ \t]*:[ \t\r\n]|(?<quote>["'])[\w.-]+\k<quote>[ \t]*:/uy,
];

const endsAlike = (
  bracket: string | undefined,
  text: string,
  end: number
): boolean => {
  const inBrackets =
    bracket === "{" && text[end] === ","
      ? TAG_END_BEFORE_KEY
      : TAG_END_IN_BRACKETS;

  const patterns = bracket === undefined ? TAG_END : inBrackets;
  let start = end;

  return patterns.every((pattern) => {
    pattern.lastIndex = start;

    const isMatch = pattern.test(text);

    start = pattern.lastIndex;

    return isMatch;
  });
};

const describeMark = (
  { bracket, start, text }: YamlToken,
  source: string
): string | undefined => {
  const end = start + text.length;

  switch (text[0]) {
    case "!": {
      return endsAlike(bracket, source, end)
        ? undefined
        : "A tag ends only at a blank in some versions of Compose";
    }

    case "&":
    case "*": {
      return /^.[\w-]+[:?]/u.test(text)
        ? 'An anchor name ends at a ":" or "?" in some versions of Compose'
        : undefined;
    }

    default: {
      return undefined;
    }
  }
};

const describeOtherReading = (
  token: YamlToken,
  source: string
): string | undefined => {
  // The yaml package takes any quote at the end for the closing one. go-yaml
  // reads on.
  if (isQuoted(token)) {
    return isClosed(token.text) ? undefined : "Missing closing quote";
  }

  if (!token.isValue) {
    return describeMark(token, source);
  }

  return token.bracket !== undefined && token.text.startsWith("?")
    ? 'A "?" in brackets starts a key in some versions of Compose'
    : undefined;
};

/**
 * Says where Compose may read a file in another way than the yaml package,
 * which would hide a setting from every rule. The quotes and the comments are
 * mistakes of the yaml package. The rest are habits of go-yaml v3, which
 * compose-go 2.9 reads with. compose-go 2.18 reads with go-yaml v4, which
 * dropped them, so the file has two meanings.
 */
export const findOtherReading = ({
  lineCounter,
  text,
}: YamlText): string | undefined => {
  const key = new KeyColumn();

  for (const token of readTokens(text)) {
    const cause = key.findCause(token);

    const said =
      cause === undefined
        ? describeOtherReading(token, text)
        : "A comment above a value must stand further right than the key or list item of the value";

    if (said !== undefined) {
      const { col, line } = lineCounter.linePos(cause ?? token.start);

      return `${said} at line ${line}, column ${col}`;
    }
  }

  return undefined;
};
