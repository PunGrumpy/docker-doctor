import {
  isCollection,
  isPair,
  isScalar,
  parseDocument,
  Scalar,
  visit,
} from "yaml";
import type { Document, YAMLMap, YAMLSeq } from "yaml";

import type { Random } from "./random";

type Value = Scalar | YAMLMap | YAMLSeq;

const TAGS = ["!reset", "!override", "!!set", "!x"];
const LINE_WIDTHS = [0, 20, 80];

const SCALAR_STYLES = [
  Scalar.BLOCK_FOLDED,
  Scalar.BLOCK_LITERAL,
  Scalar.PLAIN,
  Scalar.QUOTE_DOUBLE,
  Scalar.QUOTE_SINGLE,
] as const;

const valuesOf = (document: Document.Parsed): Value[] => {
  const values: Value[] = [];

  visit(document, (_key, node) => {
    if (isScalar(node) || isCollection(node)) {
      values.push(node);
    }
  });

  return values;
};

const replaceWithAlias = (
  document: Document.Parsed,
  replaced: Value,
  source: Value
): void => {
  visit(document, (_key, node) => {
    if (isPair(node) && node.value === replaced) {
      node.value = document.createAlias(source);
    }
  });
};

/**
 * Writes one value of the file in another way: block YAML as flow and back, a
 * scalar in another style, a tag, or an alias in its place.
 */
export const restyleYaml = (content: string, random: Random): string => {
  const document = parseDocument(content, { logLevel: "silent" });
  const values = valuesOf(document);

  if (document.errors.length > 0 || values.length === 0) {
    return content;
  }

  const value = random.pick(values);

  if (random.chance(0.2)) {
    value.tag = random.pick(TAGS);
  } else if (random.chance(0.3)) {
    replaceWithAlias(document, value, random.pick(values));
  } else if (isScalar(value)) {
    value.type = random.pick(SCALAR_STYLES);
  } else {
    value.flow = value.flow !== true;
  }

  try {
    return document.toString({ lineWidth: random.pick(LINE_WIDTHS) });
  } catch {
    // The alias may stand before its anchor, or inside it.
    return content;
  }
};
