import type { Document, Tags } from "yaml";
import { Lexer, LineCounter, parseAllDocuments } from "yaml";

import { stripLeadingBom } from "./dockerfile-directives";

// go-yaml, which reads the files for Compose, ends a line at these too
// (`yamlprivateh.go` `is_break`). The yaml package takes them for text.
const LONE_LINE_BREAK = /\r(?!\n)|[\u0085\u2028\u2029]/u;
const LONE_LINE_BREAKS = new RegExp(LONE_LINE_BREAK, "gu");

// Of the four, the two that go-yaml turns to a blank inside a value. It keeps
// the others as they are.
const FOLDED_LINE_BREAKS = /\r(?!\n)|\u0085/gu;

// What the lexer of the yaml package adds between the pieces of a text: the
// start of a document, the end of a flow collection it gives up on, and, in
// front of an unquoted or a block value, the start of a value.
const DOCUMENT_MARK = "\u0002";
const FLOW_END_MARK = "\u0018";
const VALUE_MARK = "\u001F";

const FLOW_DEPTH = new Map([
  ["[", 1],
  ["]", -1],
  ["{", 1],
  ["}", -1],
]);

// The file with its lone line breaks as part of the values they stand in, or
// undefined when one of them ends a comment or a line of the block structure.
// go-yaml asks for no indentation after a break inside quotes or brackets.
// The yaml package does, and refuses a file that Compose runs. Up to the first
// of these breaks both read a file alike, so where the lexer sees quotes or
// brackets around it, go-yaml does too, and so on to the last one.
const keepBreaksInValues = (source: string): string | undefined => {
  const lexer = new Lexer();
  let text = "";
  let depth = 0;
  let isValue = false;

  for (const token of lexer.lex(source.replaceAll(LONE_LINE_BREAKS, " "))) {
    if (!isValue && token === VALUE_MARK) {
      isValue = true;
    } else if (!isValue && token === FLOW_END_MARK) {
      depth = 0;
    } else if (isValue || token !== DOCUMENT_MARK) {
      const written = source.slice(text.length, text.length + token.length);

      const isQuoted =
        !isValue && (token.startsWith('"') || token.startsWith("'"));

      const isOutside = depth < 1 || token.startsWith("#");

      if (!isQuoted && isOutside && LONE_LINE_BREAK.test(written)) {
        return undefined;
      }

      text +=
        isValue || isQuoted
          ? written.replaceAll(FOLDED_LINE_BREAKS, " ")
          : token;
      depth += isValue ? 0 : (FLOW_DEPTH.get(token) ?? 0);
      isValue = false;
    }
  }

  return text.length === source.length ? text : undefined;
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

// go-yaml reads these collections as the list or mapping they are written as,
// and it decodes bytes to text. The yaml package builds values for them that
// no rule reads, so a tag hid what it stands on.
const GO_YAML_TAGS: Tags = [
  { collection: "seq", tag: "tag:yaml.org,2002:omap" },
  { collection: "seq", tag: "tag:yaml.org,2002:pairs" },
  { collection: "map", tag: "tag:yaml.org,2002:set" },
  {
    resolve: (source: string): string =>
      Buffer.from(source, "base64").toString(),
    tag: "tag:yaml.org,2002:binary",
  },
];

interface YamlDocuments {
  documents: Document.Parsed[];
  lineCounter: LineCounter;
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
    uniqueKeys,
  });

  return { documents: "empty" in parsed ? [] : parsed, lineCounter };
};
