import type { Document, Scalar, Tags } from "yaml";
import { Composer, LineCounter, YAMLParseError } from "yaml";

import { stripLeadingBom } from "./dockerfile-directives";
import type { YamlToken } from "./yaml-tokens";
import {
  isClosed,
  isComment,
  isQuoted,
  MAX_DEPTH,
  parseTokens,
  readTokens,
} from "./yaml-tokens";

// go-yaml, which reads the files for Compose, ends a line at these too
// (`yamlprivateh.go` `is_break`). The yaml package takes them for text.
const LONE_LINE_BREAK = /\r(?!\n)|[\u0085\u2028\u2029]/u;
const LONE_LINE_BREAKS = new RegExp(LONE_LINE_BREAK, "gu");

// Of the four, the two that go-yaml turns to a blank inside a value. It keeps
// the others as they are.
const FOLDED_LINE_BREAKS = /\r(?!\n)|\u0085/gu;

// The same in double quotes, where a backslash takes the next character with it.
const ESCAPES_AND_FOLDED_LINE_BREAKS = /\\(?:\r\n|[\s\S])|\r(?!\n)|\u0085/gu;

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

// Whether the line breaks of a token stand inside quotes or brackets. Where a
// newline must not stand in a value, the yaml package cuts the value short and
// gives the newline a token of its own.
const isInsideValue = (token: YamlToken, previous?: YamlToken): boolean => {
  const isCut =
    previous !== undefined && isQuoted(previous) && !isClosed(previous.text);

  if (isCut || isQuoted(token)) {
    return true;
  }

  const endsComment =
    isComment(token) || (previous !== undefined && isComment(previous));

  return token.bracket !== undefined && !endsComment;
};

// Reads `text`, which is the file with a blank or a newline for each lone line
// break. Gives the file with a blank for each break that stands inside a value
// there and a newline for the others, and the same file with the values as
// go-yaml reads them.
const placeLineBreaks = (source: string, text: string) => {
  let placed = "";
  let values = "";
  let previous: YamlToken | undefined;

  for (const token of readTokens(text)) {
    const written = source.slice(token.start, token.start + token.text.length);

    if (LONE_LINE_BREAK.test(written)) {
      const isInside = isInsideValue(token, previous);
      const piece = written.replaceAll(LONE_LINE_BREAKS, isInside ? " " : "\n");
      const isText = isInside && (token.isValue || isQuoted(token));

      placed += piece;
      values += isText ? foldLineBreaks(written) : piece;
    } else {
      placed += written;
      values += written;
    }

    previous = token;
  }

  return { placed, values };
};

const MAX_READINGS = 10;

// go-yaml asks for no indentation after a line break inside quotes or brackets.
// The yaml package does, and refuses a file that Compose runs. So a lone line
// break there becomes a blank, and any other one a newline. What a break stands
// in depends on the breaks before it. Each reading starts from what the last
// one found and gets at least one more of them right, until nothing changes.
const readLineBreaks = (source: string): string => {
  let text = source.replaceAll(LONE_LINE_BREAKS, " ");

  for (let count = 0; count < MAX_READINGS; count += 1) {
    const { placed, values } = placeLineBreaks(source, text);

    if (placed === text) {
      return values;
    }

    text = placed;
  }

  // With newlines alone, the yaml package reads the file as go-yaml does or
  // refuses it.
  return source.replaceAll(LONE_LINE_BREAKS, "\n");
};

export interface YamlText {
  /** Finds the line of an offset in `text`, as an editor counts lines. */
  lineCounter: LineCounter;
  /** The file, with no line break left that only go-yaml knows. */
  text: string;
}

// The yaml package takes a tab at the end of the file for the indentation of a
// value, and refuses the file. In front of a newline the tab is a blank line.
const endBlankLine = (text: string): string => {
  const lastLine = text.slice(text.lastIndexOf("\n") + 1);

  return lastLine.includes("\t") && lastLine.trim() === "" ? `${text}\n` : text;
};

/**
 * Prepares a Compose file so that the yaml package finds the keys Compose
 * finds. A comment that ends in a lone carriage return would otherwise hide
 * the setting after it, and a byte order mark would indent the first line.
 * No character moves, so an offset in the text is an offset in the file.
 */
export const toYamlText = (content: string): YamlText => {
  const source = stripLeadingBom(content);
  const lineCounter = new LineCounter();

  lineCounter.addNewLine(0);

  for (const { index } of source.matchAll(/\n/gu)) {
    lineCounter.addNewLine(index + 1);
  }

  const text = LONE_LINE_BREAK.test(source) ? readLineBreaks(source) : source;

  return { lineCounter, text: endBlankLine(text) };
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
  const composer = new Composer({
    customTags: (tags) => [...GO_YAML_TAGS, ...customTags, ...tags],
    merge: true,
    uniqueKeys,
  });

  let deepAt: number | undefined;

  const tokens = parseTokens(text, (offset) => {
    deepAt = offset;
  });

  const documents = [...composer.compose(tokens)];

  if (deepAt !== undefined) {
    documents
      .at(-1)
      ?.errors.unshift(
        new YAMLParseError(
          [deepAt, deepAt + 1],
          "RESOURCE_EXHAUSTION",
          `Values nest more than ${MAX_DEPTH} levels deep`
        )
      );
  }

  return { documents, lineCounter, text };
};
