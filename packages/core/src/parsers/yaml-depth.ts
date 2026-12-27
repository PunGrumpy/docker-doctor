import type { Document, Node, Pair } from "yaml";
import { isCollection, isNode, isPair } from "yaml";

import type { AliasTargets } from "./yaml-to-js";
import { isMergeKey, nodeError, nodeOrNull, resolveNode } from "./yaml-to-js";
import { MAX_DEPTH } from "./yaml-tokens";

interface DepthWalk {
  depths: Map<Node, number>;
  targets: AliasTargets;
}

interface Child {
  /** How many levels it stands below the collection that holds it. */
  levels: number;
  node: Node | null;
}

// `<<: *a` puts the keys of a mapping in place of the merge key, no level deeper.
const childrenOf = (item: Node | Pair): Child[] =>
  isPair(item)
    ? [
        { levels: 1, node: nodeOrNull(item, "key") },
        {
          levels: isMergeKey(item.key) ? 0 : 1,
          node: nodeOrNull(item, "value"),
        },
      ]
    : [{ levels: 1, node: item }];

// An alias stands behind its anchor, so the walk already knows how deep that value is
// and never goes down more than the parser allows.
const depthOf = (node: Node | null, walk: DepthWalk): number => {
  const value = resolveNode(node ?? undefined, walk.targets);

  if (!isCollection(value)) {
    return 0;
  }

  const known = walk.depths.get(value);

  if (known !== undefined) {
    return known;
  }

  // An alias to a value that holds it is refused elsewhere.
  walk.depths.set(value, 0);

  let depth = 1;

  for (const item of value.items) {
    for (const child of isNode(item) || isPair(item) ? childrenOf(item) : []) {
      depth = Math.max(depth, depthOf(child.node, walk) + child.levels);
    }
  }

  if (depth > MAX_DEPTH) {
    throw nodeError(
      value,
      "RESOURCE_EXHAUSTION",
      `Values nest more than ${MAX_DEPTH} levels deep once their aliases are applied`
    );
  }

  walk.depths.set(value, depth);

  return depth;
};

/** Refuses a document whose aliases nest deeper than its text does. */
export const checkDepth = (doc: Document, targets: AliasTargets): void => {
  if (targets.size > 0) {
    depthOf(doc.contents, { depths: new Map(), targets });
  }
};
