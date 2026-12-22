import type { Document, Tags } from "yaml";
import { LineCounter, parseAllDocuments } from "yaml";

import { stripLeadingBom } from "./dockerfile-directives";

// go-yaml, which reads the files for Compose, ends a line at these too
// (`yamlprivateh.go` `is_break`). The yaml package takes them for text.
const GO_YAML_LINE_BREAK = /\r(?!\n)|[\u0085\u2028\u2029]/gu;

export interface YamlText {
  /** Finds the line of an offset in `text`, as an editor counts lines. */
  lineCounter: LineCounter;
  /** The file, with a `\n` for each line break only go-yaml knows. */
  text: string;
}

/**
 * Prepares a Compose file so that the yaml package finds the keys Compose
 * finds. A comment that ends in a lone carriage return would otherwise hide
 * the setting after it, and a byte order mark would indent the first line.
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

  return { lineCounter, text: source.replaceAll(GO_YAML_LINE_BREAK, "\n") };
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
