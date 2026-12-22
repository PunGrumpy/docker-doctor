import type { Document, Scalar, Tags } from "yaml";
import { Lexer, LineCounter, parseAllDocuments } from "yaml";

import { stripLeadingBom } from "./dockerfile-directives";

// go-yaml, which reads the files for Compose, ends a line at these too
// (`yamlprivateh.go` `is_break`). The yaml package takes them for text.
const LONE_LINE_BREAK = /\r(?!\n)|[\u0085\u2028\u2029]/u;
const LONE_LINE_BREAKS = new RegExp(LONE_LINE_BREAK, "gu");

// Of the four, the two that go-yaml turns to a blank inside a value. It keeps
// the others as they are.
const FOLDED_LINE_BREAKS = /\r(?!\n)|\u0085/gu;

// The same in double quotes, where a backslash takes the next character with it.
const ESCAPES_AND_FOLDED_LINE_BREAKS = /\\(?:\r\n|[\s\S])|\r(?!\n)|\u0085/gu;

// What the lexer of the yaml package adds between the pieces of a text: the
// start of a document, the end of a flow collection it gives up on, and, in
// front of an unquoted or a block value, the start of a value.
const DOCUMENT_MARK = "\u0002";
const FLOW_END_MARK = "\u0018";
const VALUE_MARK = "\u001F";

interface YamlToken {
  /** The bracket the token stands in. There is none in the block structure. */
  bracket: string | undefined;
  isValue: boolean;
  start: number;
  text: string;
}

// The tokens the yaml package cuts a text into, without the marks it adds.
const readTokens = function* readTokens(text: string): Generator<YamlToken> {
  const brackets: string[] = [];
  let isValue = false;
  let start = 0;

  for (const token of new Lexer().lex(text)) {
    if (!isValue && token === VALUE_MARK) {
      isValue = true;
    } else if (!isValue && token === FLOW_END_MARK) {
      brackets.length = 0;
    } else if (isValue || token !== DOCUMENT_MARK) {
      yield { bracket: brackets.at(-1), isValue, start, text: token };

      if (!isValue && (token === "[" || token === "{")) {
        brackets.push(token);
      } else if (!isValue && (token === "]" || token === "}")) {
        brackets.pop();
      }

      start += token.length;
      isValue = false;
    }
  }
};

const isQuoted = ({ isValue, text }: YamlToken): boolean =>
  !isValue && (text.startsWith('"') || text.startsWith("'"));

// Behind a backslash go-yaml drops each of the four breaks and the blanks after
// it. The yaml package does so for a newline.
const foldEscape = (found: string): string => {
  if (!found.startsWith("\\")) {
    return " ";
  }

  return LONE_LINE_BREAK.test(found) ? "\\\n" : found;
};

const foldLineBreaks = (value: string): string =>
  value.startsWith('"')
    ? value.replaceAll(ESCAPES_AND_FOLDED_LINE_BREAKS, foldEscape)
    : value.replaceAll(FOLDED_LINE_BREAKS, " ");

// The file with its lone line breaks as part of the values they stand in, or
// undefined when one of them ends a comment or a line of the block structure.
// go-yaml asks for no indentation after a break inside quotes or brackets.
// The yaml package does, and refuses a file that Compose runs. Up to the first
// of these breaks both read a file alike, so where the lexer sees quotes or
// brackets around it, go-yaml does too, and so on to the last one.
const keepBreaksInValues = (source: string): string | undefined => {
  let kept = "";

  for (const token of readTokens(source.replaceAll(LONE_LINE_BREAKS, " "))) {
    const { bracket, isValue, start, text } = token;
    const written = source.slice(start, start + text.length);
    const isOutside = bracket === undefined || text.startsWith("#");

    if (!isQuoted(token) && isOutside && LONE_LINE_BREAK.test(written)) {
      return undefined;
    }

    kept += isValue || isQuoted(token) ? foldLineBreaks(written) : text;
  }

  return kept.length === source.length ? kept : undefined;
};

export interface YamlText {
  /** Finds the line of an offset in `text`, as an editor counts lines. */
  lineCounter: LineCounter;
  /** The file, with no line break left that only go-yaml knows. */
  text: string;
}

/**
 * Prepares a Compose file so that the yaml package finds the keys Compose
 * finds. A comment that ends in a lone carriage return would otherwise hide
 * the setting after it, and a byte order mark would indent the first line.
 * The text keeps its length, so an offset in it is an offset in the file.
 */
export const toYamlText = (content: string): YamlText => {
  const source = stripLeadingBom(content);
  const lineCounter = new LineCounter();

  lineCounter.addNewLine(0);

  for (const { index } of source.matchAll(/\n/gu)) {
    lineCounter.addNewLine(index + 1);
  }

  // The parser reports each line break it reads, and an editor does not show
  // all of them.
  lineCounter.addNewLine = (offset) => offset;

  const text = LONE_LINE_BREAK.test(source)
    ? (keepBreaksInValues(source) ?? source.replaceAll(LONE_LINE_BREAKS, "\n"))
    : source;

  return { lineCounter, text };
};

// The yaml package cuts a quoted value where a line starts too far left. It
// then takes the last quote of `'it''` or `"it\"` for the closing one, though
// the quote is part of the value, and go-yaml reads on.
const isClosed = (quoted: string): boolean => {
  const inner = quoted.slice(1, -1);
  const escapeCharacter = quoted.startsWith("'") ? "'" : "\\";
  let end = inner.length;

  while (inner[end - 1] === escapeCharacter) {
    end -= 1;
  }

  return (inner.length - end) % 2 === 0;
};

const describeOtherReading = (
  { bracket, isValue, text }: YamlToken,
  before: YamlToken | undefined,
  next = " "
): string | undefined => {
  if (isValue) {
    return bracket !== undefined && text.startsWith("?")
      ? 'A "?" in brackets starts a key in some versions of Compose'
      : undefined;
  }

  switch (text[0]) {
    case "'":
    case '"': {
      return isClosed(text) ? undefined : "Missing closing quote";
    }

    case "!": {
      return next.trim() === ""
        ? undefined
        : "A tag ends only at a blank in some versions of Compose";
    }

    case "&":
    case "*": {
      return /^.[\w-]+[:?]/u.test(text)
        ? 'An anchor name ends at a ":" or "?" in some versions of Compose'
        : undefined;
    }

    case ":": {
      const endsItem = next === "," || next === "]";

      return bracket === "[" && endsItem && before?.isValue === true
        ? 'A ":" at the end of a list item is part of it in some versions of Compose'
        : undefined;
    }

    default: {
      return undefined;
    }
  }
};

/**
 * Says where Compose may read a file in another way than the yaml package,
 * which would hide a setting from every rule. Except for the quotes, these
 * are habits of go-yaml v3, which compose-go 2.9 reads with. compose-go 2.18
 * reads with go-yaml v4, which dropped them, so the file has two meanings.
 */
export const findOtherReading = ({
  lineCounter,
  text,
}: YamlText): string | undefined => {
  let before: YamlToken | undefined;

  for (const token of readTokens(text)) {
    const next = text[token.start + token.text.length];
    const said = describeOtherReading(token, before, next);

    if (said !== undefined) {
      const { col, line } = lineCounter.linePos(token.start);

      return `${said} at line ${line}, column ${col}`;
    }

    before = token.text.trim() === "" ? before : token;
  }

  return undefined;
};

const BINARY_TAG = "tag:yaml.org,2002:binary";

const LINE_BREAKS = /[\r\n]/gu;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/u;

// Go needs the padding and skips line breaks. Node decodes any text.
const isBase64 = (source: string): boolean => {
  const text = source.replaceAll(LINE_BREAKS, "");

  return text.length % 4 === 0 && BASE64_RE.test(text);
};

// go-yaml reads these collections as the list or mapping they are written as,
// and it decodes bytes to text. The yaml package builds values for them that
// no rule reads, so a tag hid what it stands on.
const GO_YAML_TAGS: Tags = [
  { collection: "seq", tag: "tag:yaml.org,2002:omap" },
  { collection: "seq", tag: "tag:yaml.org,2002:pairs" },
  { collection: "map", tag: "tag:yaml.org,2002:set" },
  {
    resolve: (source: string, onError: (message: string) => void): string => {
      if (!isBase64(source)) {
        onError("!!binary value contains invalid base64 data");
      }

      return Buffer.from(source, "base64").toString();
    },
    tag: BINARY_TAG,
  },
];

export const isBinary = ({ tag }: Scalar): boolean => tag === BINARY_TAG;

interface YamlDocuments extends YamlText {
  documents: Document.Parsed[];
}

/**
 * Reads the YAML documents of a Compose file. Compose files rely on YAML 1.1
 * merge keys (`<<: *anchor`), which yaml's default 1.2 schema leaves as a
 * literal key without the merge option.
 */
export const parseComposeYaml = (
  content: string,
  {
    customTags = [],
    uniqueKeys = false,
  }: { customTags?: Tags; uniqueKeys?: boolean } = {}
): YamlDocuments => {
  const { lineCounter, text } = toYamlText(content);

  // yaml checks a key against every earlier key of its mapping, which takes
  // time quadratic in the mapping's size, so it is off unless asked for. A
  // file with a `%YAML 1.1` line has tags of its own, and the first one with
  // a name counts.
  const parsed = parseAllDocuments(text, {
    customTags: (tags) => [...GO_YAML_TAGS, ...customTags, ...tags],
    lineCounter,
    merge: true,
    // Each message would quote its lines, which takes time quadratic in the
    // number of errors. No reader sees more than the first message.
    prettyErrors: false,
    uniqueKeys,
  });

  return { documents: "empty" in parsed ? [] : parsed, lineCounter, text };
};
