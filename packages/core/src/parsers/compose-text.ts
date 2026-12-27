import type { Document, LineCounter, Node, Scalar } from "yaml";
import { isAlias, isNode, isPair, isScalar } from "yaml";

import type { ComposeText } from "../types/index";
import { nodesOf } from "./yaml-to-js";

export const isText = (node: unknown): node is Scalar<string> =>
  isScalar(node) && typeof node.value === "string";

export const countLines = (text: string): number => text.split("\n").length;

/** The key that each value is written under. An alias is not such a value. */
export const findKeys = (
  documents: readonly Document[]
): ReadonlyMap<Node, Node> => {
  const keys = new Map<Node, Node>();

  for (const doc of documents) {
    for (const node of nodesOf(doc)) {
      if (
        isPair(node) &&
        isNode(node.key) &&
        isNode(node.value) &&
        !isAlias(node.value)
      ) {
        keys.set(node.value, node.key);
      }
    }
  }

  return keys;
};

/** Where a text under this key is written. A list item has no key. */
export const placeText = (
  text: Scalar<string>,
  key: Node | undefined,
  lineCounter: LineCounter
): ComposeText => {
  const lineOf = (node: Node): number =>
    lineCounter.linePos(node.range?.[0] ?? 0).line;

  // The block starts at its `|`, and its text in the next line.
  return text.type === "BLOCK_LITERAL"
    ? { line: lineOf(text) + 1, literalLines: countLines(text.value) }
    : { line: lineOf(key ?? text) };
};
