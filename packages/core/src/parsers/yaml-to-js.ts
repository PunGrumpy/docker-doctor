import type {
  Alias,
  Document,
  ErrorCode,
  Node,
  Pair,
  YAMLMap,
  YAMLSeq,
} from "yaml";
import {
  isAlias,
  isCollection,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  Scalar,
  YAMLParseError,
} from "yaml";

// The nodes and pairs of a document in the order they are written, each
// collection before its items. yaml's `visit` copies the path to a node at
// every node, which takes time quadratic in the depth of the document.
export const nodesOf = function* nodesOf(
  doc: Document
): Generator<Node | Pair> {
  const pending: unknown[] = [doc.contents];

  while (pending.length > 0) {
    const node = pending.pop();

    if (isPair(node)) {
      pending.push(node.value, node.key);
      yield node;
    } else if (isNode(node)) {
      for (const item of isCollection(node) ? node.items.toReversed() : []) {
        pending.push(item);
      }

      yield node;
    }
  }
};

// Each alias and the node it names: the last node before it with its anchor,
// the node yaml's `Alias.resolve` finds. That method walks the document up
// to the alias on every call. This map is built in one walk.
export type AliasTargets = ReadonlyMap<Alias, Node>;

/** The node itself, or the one it names when it is an alias. */
export const resolveNode = (
  node: Pair["key"],
  targets: AliasTargets
): Node | undefined => {
  if (isAlias(node)) {
    return targets.get(node);
  }

  return isNode(node) ? node : undefined;
};

export const findAliasTargets = (doc: Document): AliasTargets => {
  const targets = new Map<Alias, Node>();
  const anchored = new Map<string, Node>();

  for (const node of nodesOf(doc)) {
    if (isAlias(node)) {
      const target = anchored.get(node.source);

      if (target !== undefined) {
        targets.set(node, target);
      }
    } else if (isNode(node) && node.anchor !== undefined) {
      anchored.set(node.anchor, node);
    }
  }

  return targets;
};

/** An error at a node, which the parser reports with its line and column. */
export const nodeError = (
  node: Node | null,
  code: ErrorCode,
  message: string
): YAMLParseError => {
  const [start, end] = node?.range ?? [0, 0];

  return new YAMLParseError([start, end], code, message);
};

const MERGE_KEY = "<<";

// A key yaml merges on: a plain `<<`, which its merge tag reads as a symbol.
export const isMergeKey = (key: unknown): key is Scalar => {
  if (!isScalar(key)) {
    return false;
  }

  const { value } = key;

  if (typeof value === "symbol") {
    return value.description === MERGE_KEY;
  }

  const isPlain = key.type === undefined || key.type === Scalar.PLAIN;

  return isPlain && value === MERGE_KEY;
};

// A scalar's value in the core schema with the parser's tags, a `Date` from
// the timestamp tag yaml always knows, or the symbol of a `<<` key.
type YamlScalar = string | number | boolean | bigint | symbol | null | Date;

export type YamlValue = YamlScalar | YamlValue[] | YamlObject;

export interface YamlObject {
  [name: string]: YamlValue;
  [name: symbol]: YamlValue;
}

const SCALAR_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "symbol",
]);

// Every value yaml resolves a scalar to with the parser's options.
const isYamlScalar = (value: unknown): value is YamlScalar =>
  value === null || SCALAR_TYPES.has(typeof value) || value instanceof Date;

const isSymbol = (value: YamlScalar): value is symbol =>
  typeof value === "symbol";

// The property name JavaScript makes of a key, as yaml's merge does when it
// copies the key into an object.
const toPropertyKey = (key: YamlScalar): PropertyKey =>
  isSymbol(key) ? key : String(key);

const setProperty = (map: YamlObject, name: PropertyKey, value: YamlValue) => {
  Object.defineProperty(map, name, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
};

// yaml's `toJS()` returns a scalar's value as its tag resolved it.
const scalarValue = ({ value }: Scalar): YamlScalar => {
  if (!isYamlScalar(value)) {
    throw new TypeError("A YAML scalar holds a value of an unknown type");
  }

  return value;
};

export const nodeOrNull = (pair: Pair, side: "key" | "value"): Node | null => {
  const node = pair[side];

  return isNode(node) ? node : null;
};

// yaml names a property after the key's value, or after the alias when that
// stands for a `Date`.
const propertyName = (key: Node | null, value: YamlScalar): string =>
  isAlias(key) && value instanceof Date ? `*${key.source}` : String(value);

class YamlBuilder {
  // One value per container, registered before it is filled, so an alias
  // inside its own anchor shares the value as yaml's does.
  readonly #built = new Map<Node, YamlValue>();
  // The entries each merged mapping adds, keyed by each key's value, in
  // yaml's order.
  readonly #merged = new Map<YAMLMap, Map<YamlScalar, YamlValue>>();
  readonly #targets: AliasTargets;

  constructor(targets: AliasTargets) {
    this.#targets = targets;
  }

  build(node: Node | null): YamlValue {
    if (node === null) {
      return null;
    }

    if (isAlias(node)) {
      return this.build(this.#target(node));
    }

    if (isScalar(node)) {
      return scalarValue(node);
    }

    const built = this.#built.get(node);

    if (built !== undefined) {
      return built;
    }

    if (isSeq(node)) {
      return this.#buildSeq(node);
    }

    const map: YamlObject = {};

    this.#built.set(node, map);

    for (const pair of node.items) {
      this.#addPair(map, pair);
    }

    return map;
  }

  #target(alias: Alias): Node {
    const target = this.#targets.get(alias);

    if (target === undefined) {
      throw nodeError(
        alias,
        "BAD_ALIAS",
        "Unresolved alias (the anchor must be set before the alias)"
      );
    }

    return target;
  }

  #buildSeq(node: YAMLSeq): YamlValue[] {
    const seq: YamlValue[] = [];

    this.#built.set(node, seq);

    for (const item of node.items) {
      seq.push(this.build(isNode(item) ? item : null));
    }

    return seq;
  }

  // yaml names a property after a key of any kind. Compose refuses a key that
  // is a list, a mapping or null, and so does this.
  #buildKey(key: Node | null): NonNullable<YamlScalar> {
    const value = this.#keyValue(key);

    if (value === null) {
      throw nodeError(
        key,
        "NON_STRING_KEY",
        "A mapping key must not be empty or null"
      );
    }

    return value;
  }

  #keyValue(key: Node | null): YamlScalar {
    const node = isAlias(key) ? this.#target(key) : key;

    if (isCollection(node)) {
      throw nodeError(
        key,
        "NON_STRING_KEY",
        "A mapping key must not be a list or a mapping"
      );
    }

    return isScalar(node) ? scalarValue(node) : null;
  }

  #addPair(map: YamlObject, pair: Pair) {
    if (isMergeKey(pair.key)) {
      this.#mergeInto(map, nodeOrNull(pair, "value"));

      return;
    }

    const key = nodeOrNull(pair, "key");
    const value = this.#buildKey(key);

    setProperty(
      map,
      propertyName(key, value),
      this.build(nodeOrNull(pair, "value"))
    );
  }

  // The YAML 1.1 merge rule as yaml applies it: each source adds the keys the
  // map does not hold yet, earlier sources first.
  #mergeInto(map: YamlObject | Map<YamlScalar, YamlValue>, value: Node | null) {
    const source = resolveNode(value, this.#targets);
    const sources = isSeq(source) ? source.items : [source];

    for (const item of sources) {
      const mapping = resolveNode(item, this.#targets);

      if (!isMap(mapping)) {
        throw new Error("Merge sources must be maps or map aliases");
      }

      for (const [key, entry] of this.#mergedEntries(mapping)) {
        if (map instanceof Map) {
          if (!map.has(key)) {
            map.set(key, entry);
          }
        } else if (!Object.hasOwn(map, toPropertyKey(key))) {
          setProperty(map, toPropertyKey(key), entry);
        }
      }
    }
  }

  // yaml reads a merged mapping into a `Map` keyed by each key's value, and
  // copies those keys, not the property names the mapping has on its own. An
  // alias or a `!!binary` key can repeat a key. yaml and go-yaml v4 then take the
  // last one, also in a mapping that is not merged. go-yaml v3 takes the first one
  // here, so the file has two meanings.
  #mergedEntries(mapping: YAMLMap): Map<YamlScalar, YamlValue> {
    const known = this.#merged.get(mapping);

    if (known !== undefined) {
      return known;
    }

    const entries = new Map<YamlScalar, YamlValue>();
    const own = new Set<YamlScalar>();

    for (const pair of mapping.items) {
      if (isMergeKey(pair.key)) {
        this.#mergeInto(entries, nodeOrNull(pair, "value"));
      } else {
        const node = nodeOrNull(pair, "key");
        const key = this.#keyValue(node);

        if (own.has(key)) {
          throw nodeError(
            node,
            "DUPLICATE_KEY",
            "Versions of Compose differ in the value they take for a key that a merged mapping sets twice"
          );
        }

        own.add(key);

        // Compose leaves an entry with a null key out of a merge.
        if (key !== null) {
          entries.set(key, this.build(nodeOrNull(pair, "value")));
        }
      }
    }

    this.#merged.set(mapping, entries);

    return entries;
  }
}

/**
 * The document as yaml's `toJS()` builds it, with each alias bound through
 * `targets`. A key that is a list or a mapping is refused. A merged mapping is
 * read once and its keys copied at each merge, so the cost grows with the
 * written nodes and the merged keys.
 */
export const toJsValue = (doc: Document, targets: AliasTargets): YamlValue =>
  new YamlBuilder(targets).build(doc.contents);
