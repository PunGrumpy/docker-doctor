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

// A scalar's value in the core schema with Compose's two tags, a `Date` or
// bytes from the timestamp and binary tags yaml always knows, or the symbol of
// a `<<` key.
type YamlScalar =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | Date
  | Uint8Array;

export type YamlValue =
  | YamlScalar
  | YamlValue[]
  | YamlObject
  | Set<YamlScalar>
  | Map<YamlScalar, YamlValue>;

export interface YamlObject {
  [name: string]: YamlValue;
  [name: symbol]: YamlValue;
}

// yaml builds a mapping with this tag as a `Set` of its keys, and a sequence
// with the other as a `Map`. A document whose tag does not resolve has errors,
// which the parser refuses before it builds.
const SET_TAG = "tag:yaml.org,2002:set";
const ORDERED_MAP_TAG = "tag:yaml.org,2002:omap";
const PAIRS_TAG = "tag:yaml.org,2002:pairs";

const SCALAR_TYPES = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "symbol",
]);

// Every value yaml resolves a scalar to with the parser's options.
const isYamlScalar = (value: unknown): value is YamlScalar =>
  value === null ||
  SCALAR_TYPES.has(typeof value) ||
  value instanceof Date ||
  value instanceof Uint8Array;

const isIterable = (value: YamlScalar): value is string | Uint8Array =>
  typeof value === "string" || value instanceof Uint8Array;

// The [key, value] pair a destructuring loop takes from a merged set's
// member. A member of one character leaves the value undefined, as in yaml.
const memberEntry = (member: YamlScalar): [YamlScalar, YamlScalar] => {
  if (!isIterable(member)) {
    throw new TypeError("A merged set holds a member that is not iterable");
  }

  const [key, value] = member;

  return [key, value];
};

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

const nodeOrNull = (pair: Pair, side: "key" | "value"): Node | null => {
  const node = pair[side];

  return isNode(node) ? node : null;
};

// yaml names a property after the key's value, or after the alias when that
// stands for a `Date` or bytes.
const propertyName = (key: Node | null, value: YamlScalar): string => {
  const isObject = value instanceof Date || value instanceof Uint8Array;

  return isAlias(key) && isObject ? `*${key.source}` : String(value);
};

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
      return node.tag === ORDERED_MAP_TAG
        ? this.#buildOrderedMap(node)
        : this.#buildSeq(node);
    }

    if (node.tag === SET_TAG) {
      return this.#buildSet(node);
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

  // yaml takes each item of an `!!omap` or `!!pairs` list for a pair, so a
  // list, an empty mapping or null becomes a key without a value. Compose
  // reads the list as written and has no key to refuse there, so this leaves
  // such an item out.
  #itemsOf({ items, tag }: YAMLSeq): unknown[] {
    if (tag !== ORDERED_MAP_TAG && tag !== PAIRS_TAG) {
      return items;
    }

    return items.filter((item) => {
      if (!isPair(item) || item.value !== null) {
        return true;
      }

      const key = resolveNode(item.key, this.#targets);

      return !(isCollection(key) || (isScalar(key) && key.value === null));
    });
  }

  #buildSeq(node: YAMLSeq): YamlValue[] {
    const seq: YamlValue[] = [];

    this.#built.set(node, seq);

    // yaml reads a pair in a flow sequence, as in `[a: 1]`, as a mapping.
    // Only the pairs tag keeps an item as a pair, and yaml builds it as a
    // mapping of its own.
    for (const item of this.#itemsOf(node)) {
      if (isPair(item)) {
        const map: YamlObject = {};

        this.#addPair(map, item);
        seq.push(map);
      } else {
        seq.push(this.build(isNode(item) ? item : null));
      }
    }

    return seq;
  }

  // yaml's reading of an ordered map. It merges nothing, so `<<` stays a
  // symbol key.
  #buildOrderedMap(node: YAMLSeq): Map<YamlScalar, YamlValue> {
    const map = new Map<YamlScalar, YamlValue>();

    this.#built.set(node, map);

    for (const item of this.#itemsOf(node)) {
      if (isPair(item)) {
        const key = this.#buildKey(nodeOrNull(item, "key"));
        const value = this.build(nodeOrNull(item, "value"));

        if (map.has(key)) {
          throw new Error("Ordered maps must not include duplicate keys");
        }

        map.set(key, value);
      }
    }

    return map;
  }

  // yaml builds a set as it builds a mapping, into a `Set` that takes only
  // the keys.
  #buildSet(node: YAMLMap): Set<YamlScalar> {
    const built = this.#built.get(node);

    if (built instanceof Set) {
      return built;
    }

    const set = new Set<YamlScalar>();

    this.#built.set(node, set);

    for (const pair of node.items) {
      this.#addPair(set, pair);
    }

    return set;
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

  #addPair(map: YamlObject | Set<YamlScalar>, pair: Pair) {
    if (isMergeKey(pair.key)) {
      this.#mergeInto(map, nodeOrNull(pair, "value"));

      return;
    }

    const key = nodeOrNull(pair, "key");
    const value = this.#buildKey(key);

    if (map instanceof Set) {
      map.add(value);

      return;
    }

    setProperty(
      map,
      propertyName(key, value),
      this.build(nodeOrNull(pair, "value"))
    );
  }

  // The YAML 1.1 merge rule as yaml applies it: each source adds the keys the
  // map does not hold yet, earlier sources first.
  #mergeInto(
    map: YamlObject | Map<YamlScalar, YamlValue> | Set<YamlScalar>,
    value: Node | null
  ) {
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
        } else if (map instanceof Set) {
          map.add(key);
        } else if (!Object.hasOwn(map, toPropertyKey(key))) {
          setProperty(map, toPropertyKey(key), entry);
        }
      }
    }
  }

  // yaml reads a merged mapping into a `Map` keyed by each key's value, and
  // copies those keys, not the property names the mapping has on its own. It
  // reads a merged set as a `Set`, and its loop over the entries takes each
  // member apart as a [key, value] pair.
  #mergedEntries(mapping: YAMLMap): Iterable<[YamlScalar, YamlValue]> {
    if (mapping.tag === SET_TAG) {
      return [...this.#buildSet(mapping)].map(memberEntry);
    }

    const known = this.#merged.get(mapping);

    if (known !== undefined) {
      return known;
    }

    const entries = new Map<YamlScalar, YamlValue>();

    for (const pair of mapping.items) {
      if (isMergeKey(pair.key)) {
        this.#mergeInto(entries, nodeOrNull(pair, "value"));
      } else {
        const key = this.#keyValue(nodeOrNull(pair, "key"));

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
