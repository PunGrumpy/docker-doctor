import type { Document, Node, Pair, YAMLSeq } from "yaml";
import { isAlias, isNode, isPair, isScalar, isSeq, Scalar } from "yaml";

import { parseDocuments } from "../parsers/compose-parser";
import type { AliasTargets } from "../parsers/yaml-to-js";
import { findAliasTargets, nodesOf } from "../parsers/yaml-to-js";
import type { Span } from "./redact-secrets";
import {
  asOneWord,
  findCommandSecrets,
  findTextSecrets,
  inOrder,
  looksSecret,
  maskSpans,
  redactSecretLines,
} from "./redact-secrets";
import { isMaskedSecretValue } from "./secret-keywords";

const LINE_TEXT_RE = /\S(?:[^\n]*\S)?/gu;

// One span for each line, so a mask keeps the indentation of the lines.
const eachLine = (text: string, { end, start }: Span): Span[] =>
  [...text.slice(start, end).matchAll(LINE_TEXT_RE)].map(
    ({ 0: line, index }) => ({
      end: start + index + line.length,
      start: start + index,
    })
  );

// Where the value of a scalar is written, without its quotes or the line
// that opens its block.
const contentOf = (text: string, { range, type }: Scalar): Span => {
  const [start, end] = range ?? [0, 0];

  if (type === Scalar.QUOTE_DOUBLE || type === Scalar.QUOTE_SINGLE) {
    return { end: end - 1, start: start + 1 };
  }

  return type === Scalar.BLOCK_FOLDED || type === Scalar.BLOCK_LITERAL
    ? { end, start: text.indexOf("\n", start) + 1 }
    : { end, start };
};

const CHARACTER_RE = /\S/gu;
const DOUBLE_QUOTED_CHARACTER_RE = /\\.|\S/gsu;
const SINGLE_QUOTED_CHARACTER_RE = /''|\S/gu;

const characterPattern = ({ type }: Scalar): RegExp => {
  if (type === Scalar.QUOTE_DOUBLE) {
    return DOUBLE_QUOTED_CHARACTER_RE;
  }

  return type === Scalar.QUOTE_SINGLE
    ? SINGLE_QUOTED_CHARACTER_RE
    : CHARACTER_RE;
};

const BLANK_ESCAPE_RE = /^\\[nrt\s]$/u;
const ESCAPE_RE = /^[\\'](?=.)/su;

// The place in `content` of each character of a value, or undefined when an
// escape such as `\x41` spells one. YAML folds the blanks of a value, so a
// blank has no place.
const placeCharacters = (
  content: string,
  value: string,
  pattern: RegExp
): (Span | undefined)[] | undefined => {
  const written = [...content.matchAll(pattern)].filter(
    ({ 0: character }) => !BLANK_ESCAPE_RE.test(character)
  );

  const characters = [...value.matchAll(CHARACTER_RE)];
  const places = Array.from<Span | undefined>({ length: value.length });

  for (const [position, { 0: character, index }] of characters.entries()) {
    const { 0: spelling = "", index: start = 0 } = written.at(position) ?? {};

    if (spelling.replace(ESCAPE_RE, "") !== character) {
      return undefined;
    }

    places[index] = { end: start + spelling.length, start };
  }

  return written.length === characters.length ? places : undefined;
};

// Where the file writes the secrets found in the value of a scalar.
const placeSecrets = (
  text: string,
  scalar: Scalar,
  secrets: readonly Span[]
): Span[] => {
  if (secrets.length === 0) {
    return [];
  }

  const content = contentOf(text, scalar);

  const places = placeCharacters(
    text.slice(content.start, content.end),
    scalar.source ?? "",
    characterPattern(scalar)
  );

  if (places === undefined) {
    return eachLine(text, content);
  }

  return secrets.flatMap(({ end, start }) => {
    const inside = places
      .slice(start, end)
      .filter((place) => place !== undefined);

    return eachLine(text, {
      end: content.start + (inside.at(-1)?.end ?? 0),
      start: content.start + (inside.at(0)?.start ?? 0),
    });
  });
};

// Splits the secrets found in `words.join(" ")` by the word that holds each.
const splitByWord = (
  words: readonly string[],
  secrets: readonly Span[]
): Span[][] => {
  const ordered = inOrder(secrets);
  let from = 0;
  let position = 0;

  return words.map((word) => {
    const inside: Span[] = [];
    const wordEnd = from + word.length;

    while (position < ordered.length && ordered[position].start < wordEnd) {
      const { end, start } = ordered[position];

      inside.push({ end: Math.min(end, wordEnd) - from, start: start - from });
      position += 1;
    }

    from = wordEnd + 1;

    return inside;
  });
};

// An alias is a word of its own here, so a value with many aliases is not
// read again for each.
const wordOf = (item: Node | Pair): string => {
  if (isAlias(item)) {
    return item.source;
  }

  return isScalar(item) ? asOneWord(item.source ?? "") : "";
};

interface ListItem {
  item: Node | Pair;
  secrets: Span[];
}

// The items of a list that hold a secret, for a list that holds the words of
// a command.
const readAsCommand = (list: YAMLSeq): ListItem[] => {
  const items = list.items.filter((item) => isNode(item) || isPair(item));
  const words = items.map(wordOf);
  const secrets = splitByWord(words, findCommandSecrets(words.join(" ")));

  return items.flatMap((item, index) =>
    secrets[index].length > 0 ? [{ item, secrets: secrets[index] }] : []
  );
};

const scalarAt = (
  node: Pair["key"],
  targets: AliasTargets
): Scalar | undefined => {
  const target = isAlias(node) ? targets.get(node) : node;

  return isScalar(target) ? target : undefined;
};

// The scalars under a secret key. Each name is judged once, so a long key
// with many aliases is not read again for each.
const findSecretValues = (
  nodes: readonly (Node | Pair)[],
  targets: AliasTargets
): Scalar[] => {
  const judged = new Map<string, boolean>();

  return nodes.flatMap((node) => {
    if (!isPair(node)) {
      return [];
    }

    const name = scalarAt(node.key, targets)?.source ?? "";
    const isSecret = judged.get(name) ?? looksSecret(name);
    const value = scalarAt(node.value, targets);

    judged.set(name, isSecret);

    return isSecret && value !== undefined ? [value] : [];
  });
};

const findDocumentSecrets = (text: string, doc: Document): Span[] => {
  const nodes = [...nodesOf(doc)];
  const targets = findAliasTargets(doc);

  const listItems = nodes.flatMap((node) =>
    isSeq(node) ? readAsCommand(node) : []
  );

  const values = new Set([
    ...findSecretValues(nodes, targets),
    ...listItems.flatMap(({ item }) =>
      isAlias(item) ? (scalarAt(item, targets) ?? []) : []
    ),
  ]);

  return [
    ...[...values].flatMap((value) =>
      isMaskedSecretValue(value.source?.trim() ?? "")
        ? eachLine(text, contentOf(text, value))
        : []
    ),
    ...listItems.flatMap(({ item, secrets }) =>
      isScalar(item) ? placeSecrets(text, item, secrets) : []
    ),
    ...nodes.flatMap((node) =>
      isScalar(node)
        ? placeSecrets(text, node, findTextSecrets(node.source ?? ""))
        : []
    ),
  ];
};

/**
 * Masks the lines of a Compose file. YAML can write one value in many ways,
 * so each key, value and list item is read as YAML reads it. The lines are
 * then masked like those of any file, for the comments between them.
 */
export const redactComposeLines = (lines: readonly string[]): string[] => {
  const text = lines.join("\n");

  const secrets = parseDocuments(text).flatMap((doc) =>
    findDocumentSecrets(text, doc)
  );

  return redactSecretLines(maskSpans(text, secrets).split("\n"));
};
