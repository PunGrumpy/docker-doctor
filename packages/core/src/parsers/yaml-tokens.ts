import type { CST } from "yaml";
import { Lexer, Parser } from "yaml";

// What the lexer of the yaml package adds between the pieces of a text: the
// start of a document, the end of a flow collection it gives up on, and, in
// front of an unquoted or a block value, the start of a value.
const DOCUMENT_MARK = "\u0002";
const FLOW_END_MARK = "\u0018";
const VALUE_MARK = "\u001F";

const MARKS: ReadonlySet<string> = new Set([
  DOCUMENT_MARK,
  FLOW_END_MARK,
  VALUE_MARK,
]);

export interface YamlToken {
  /** The bracket the token stands in. There is none in the block structure. */
  bracket: string | undefined;
  isValue: boolean;
  /** What the lexer adds in front of the token. */
  marks: string;
  start: number;
  text: string;
}

export const isComment = ({ isValue, text }: YamlToken): boolean =>
  !isValue && text.startsWith("#");

export const isQuoted = ({ isValue, text }: YamlToken): boolean =>
  !isValue && (text.startsWith('"') || text.startsWith("'"));

/**
 * Whether a quoted value ends in its closing quote. The yaml package cuts one
 * where a line starts too far left, and the last quote of `'it''` or `"it\"`
 * is a part of the value.
 */
export const isClosed = (quoted: string): boolean => {
  const quote = quoted.slice(0, 1);
  const inner = quoted.slice(1, -1);
  const escapeCharacter = quote === "'" ? quote : "\\";
  let end = inner.length;

  while (inner[end - 1] === escapeCharacter) {
    end -= 1;
  }

  const isWhole = quoted.length > 1 && quoted.endsWith(quote);

  return isWhole && (inner.length - end) % 2 === 0;
};

// The colon of `[user:]` or `[user :, b]`. go-yaml v3, which Compose 2.40 reads
// with, takes it for the end of the text. The yaml package reads a mapping
// there, and so does go-yaml v4.
const lastColonAt = (text: string, offset: number): string => {
  let at = offset;

  while (text[at] === " " || text[at] === "\t") {
    at += 1;
  }

  const isLast = text.startsWith(":,", at) || text.startsWith(":]", at);

  return isLast ? text.slice(offset, at + 1) : "";
};

const followBracket = (brackets: string[], token: string) => {
  if (token === "[" || token === "{") {
    brackets.push(token);
  } else if (token === "]" || token === "}") {
    brackets.pop();
  }
};

// The tokens the yaml package cuts a text into, with the values Compose reads.
export const readTokens = function* readTokens(
  text: string
): Generator<YamlToken> {
  const brackets: string[] = [];
  let marks = "";
  let start = 0;
  // Where a value ends that took the colon behind it.
  let taken = -1;

  for (const lexeme of new Lexer().lex(text)) {
    const isValue = marks.endsWith(VALUE_MARK);

    if (!isValue && MARKS.has(lexeme)) {
      marks += lexeme;

      if (lexeme === FLOW_END_MARK) {
        brackets.length = 0;
      }

      continue;
    }

    // Behind that colon the lexer puts an empty value.
    const isTaken = start < taken || (start === taken && lexeme === "");

    if (!isTaken) {
      const bracket = brackets.at(-1);

      const colon =
        isValue && bracket === "["
          ? lastColonAt(text, start + lexeme.length)
          : "";

      yield { bracket, isValue, marks, start, text: lexeme + colon };

      taken = colon === "" ? taken : start + lexeme.length + colon.length;
    }

    if (!isValue) {
      followBracket(brackets, lexeme);
    }

    marks = "";
    start += lexeme.length;
  }
};

/**
 * How deep the values of a file may nest. go-yaml stops at 10,000 levels. The yaml
 * package calls itself for each of them, and Node.js runs out of stack at about 700.
 */
export const MAX_DEPTH = 250;

// The syntax tree the yaml package builds from these tokens. It ends where a value
// nests too deep, and `onTooDeep` gets the place.
export const parseTokens = function* parseTokens(
  text: string,
  onTooDeep?: (offset: number) => void
): Generator<CST.Token> {
  const parser = new Parser();

  for (const { marks, start, text: source } of readTokens(text)) {
    // The document itself is the first level.
    if (parser.stack.length > MAX_DEPTH + 1) {
      onTooDeep?.(start);

      break;
    }

    for (const mark of marks) {
      yield* parser.next(mark);
    }

    yield* parser.next(source);
  }

  yield* parser.end();
};
