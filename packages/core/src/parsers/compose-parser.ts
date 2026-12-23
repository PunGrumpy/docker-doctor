import type {
  Document,
  LineCounter,
  Node,
  Pair,
  Scalar,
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
  YAMLParseError,
} from "yaml";

import { ParseError } from "../errors";
import type { ComposeLocator, ComposeValue } from "../types/index";
import type { MergeRule } from "./compose-overlay";
import { mergeEntries, mergeRuleAt, overlayCompose } from "./compose-overlay";
import { isComposeMapping, isComposeValue } from "./compose-value";
import { isBinary, parseComposeYaml } from "./go-yaml";
import { findOtherReading } from "./yaml-other-reading";
import type { AliasTargets } from "./yaml-to-js";
import { findAliasTargets, isMergeKey, toJsValue } from "./yaml-to-js";

// What is wrong, and where. An error of the yaml package holds the offset. Its
// message can go on in another line when it quotes the file.
const describeYamlError = (
  cause: unknown,
  lineCounter: LineCounter
): string => {
  const text = cause instanceof Error ? cause.message : String(cause);
  const firstLine = text.split("\n", 1)[0] ?? "";

  if (!(cause instanceof YAMLParseError)) {
    return firstLine;
  }

  const { col, line } = lineCounter.linePos(cause.pos[0]);

  return `${firstLine} at line ${line}, column ${col}`;
};

// Compose's merge tags (compose-go `loader/reset.go:111-118`). `!reset`
// drops the value from its own file, and both tags delete the value earlier
// files set at that path before this file merges over them. A tagged scalar
// keeps its source text, as go-yaml decodes a scalar with an unknown tag. An
// empty one is null.
const RESET_TAG = "!reset";
const OVERRIDE_TAG = "!override";

const COMPOSE_TAGS = [
  { resolve: (): null => null, tag: RESET_TAG },
  {
    resolve: (source: string): string | null => (source === "" ? null : source),
    tag: OVERRIDE_TAG,
  },
];

// compose-go refuses a document past 100,000 node visits
// (`loader/reset.go:32` and `:96-103`), and each tagged value is one. An
// alias repeats the tagged values below its anchor, so each repeat counts
// again, and a tower of aliases is refused before it expands.
const MAX_TAGGED_VALUES = 100_000;

export type ComposePath = readonly string[];

/**
 * A Compose file as compose-go reads it. `document` has every `!reset` value
 * removed and every `!override` value kept. `replacedPaths` lists the
 * mapping-key paths that carried either tag. Compose deletes the value an
 * earlier file set at each of them before merging this file over it. In a
 * file of several YAML documents, `document` is them merged and `documents`
 * holds each one as written.
 */
export interface ComposeFile {
  document: ComposeValue;
  documents: readonly ComposeValue[];
  replacedPaths: readonly ComposePath[];
}

interface TagScan {
  // Relative paths found below each container, kept so an alias replays them
  // at every place it is used, as compose-go's `cachedResolve` does.
  found: Map<Node, ComposePath[]>;
  // The containers being scanned. An alias back to one is a cycle.
  open: Set<Node>;
  tagged: number;
  targets: AliasTargets;
}

const resolveNode = (
  node: Node | undefined,
  targets: AliasTargets
): Node | undefined => (isAlias(node) ? targets.get(node) : node);

const tagOf = (
  node: Node | undefined,
  targets: AliasTargets
): string | undefined => resolveNode(node, targets)?.tag;

const isMergeTag = (tag: string | undefined): boolean =>
  tag === RESET_TAG || tag === OVERRIDE_TAG;

const countTagged = (scan: TagScan, count: number) => {
  scan.tagged += count;

  if (scan.tagged > MAX_TAGGED_VALUES) {
    throw new Error(
      `The file holds more than ${MAX_TAGGED_VALUES} !reset and !override values once its aliases are expanded`
    );
  }
};

// A `!reset` item leaves its sequence and a `!reset` pair its mapping
// (`loader/reset.go:204-208` and `:232-234`).
const dropResetValues = (
  container: YAMLMap | YAMLSeq,
  targets: AliasTargets
) => {
  if (isSeq(container)) {
    container.items = container.items.filter(
      (item) => !(isNode(item) && tagOf(item, targets) === RESET_TAG)
    );

    return;
  }

  container.items = container.items.filter(
    (pair) => !(isNode(pair.value) && tagOf(pair.value, targets) === RESET_TAG)
  );
};

// With `merge: true`, yaml stores the value of a merge key as a symbol. Its
// source text is still `<<`.
const MERGE_KEY = "<<";

// The name of a key in the path of a tag. compose-go takes the text of the key
// for it, which is the name of the anchor for an alias and the base64 for a
// `!!binary` key.
const keyOf = ({ key }: Pick<Pair, "key">): string => {
  if (isAlias(key)) {
    return key.source;
  }

  if (!isScalar(key)) {
    return "";
  }

  return isBinary(key) || key.source === MERGE_KEY
    ? (key.source ?? "")
    : String(key.value);
};

// compose-go decodes a file with go-yaml's default alias check
// (`loader/reset.go:80`, and go.yaml.in/yaml/v4 v4.0.0
// `internal/libyaml/options.go:118-140`). It counts every value it builds,
// counts again as repeated each value an alias stands for, and refuses a
// file whose repeated values pass a share that shrinks as the file grows.
// go-yaml checks as it builds and this checks the totals, so a file whose
// written values make up the share only after its aliases passes here.
const UNCHECKED_REPEATED_VALUES = 100;
const UNCHECKED_VALUES = 1000;
const SHRINK_FROM_VALUES = 400_000;
const SHRINK_TO_VALUES = 4_000_000;
const LARGEST_REPEATED_SHARE = 0.99;
const SMALLEST_REPEATED_SHARE = 0.1;

// compose-go does not count merged values as repeats, so the share alone
// lets a chain of merge keys grow a file without limit. The largest ordinary
// file found, 500 services that merge a common block, expands to about
// 146,000 values.
const MAX_EXPANDED_VALUES = 1_000_000;

const allowedRepeatedShare = (values: number): number => {
  if (values <= SHRINK_FROM_VALUES) {
    return LARGEST_REPEATED_SHARE;
  }

  if (values >= SHRINK_TO_VALUES) {
    return SMALLEST_REPEATED_SHARE;
  }

  const progress =
    (values - SHRINK_FROM_VALUES) / (SHRINK_TO_VALUES - SHRINK_FROM_VALUES);

  return (
    LARGEST_REPEATED_SHARE -
    (LARGEST_REPEATED_SHARE - SMALLEST_REPEATED_SHARE) * progress
  );
};

// The values a node stands for once its aliases and merge keys are applied,
// and how many of them an alias repeats.
interface Expansion {
  repeated: number;
  values: number;
}

const ONE_VALUE: Expansion = { repeated: 0, values: 1 };

const NO_VALUES: Expansion = { repeated: 0, values: 0 };

interface Sizing {
  // The containers being sized. An alias back to one is a cycle.
  open: Set<Node>;
  sizes: Map<Node, Expansion>;
  targets: AliasTargets;
}

const addExpansions = (left: Expansion, right: Expansion): Expansion => ({
  repeated: left.repeated + right.repeated,
  values: left.values + right.values,
});

// yaml copies a merged mapping again at every merge, so a merge key that
// reaches a mapping it sits in would recurse until the stack overflows. The
// mappings are checked at each merge key, before the sizes of the
// containers holding them are reused.
const refuseMergeCycle = (value: Node, sizing: Sizing) => {
  const source = resolveNode(value, sizing.targets);
  const merged = isSeq(source) ? source.items : [source];

  for (const item of merged) {
    const mapping = isNode(item) ? resolveNode(item, sizing.targets) : item;

    // yaml refuses a source that is not a mapping before it reads the next.
    if (!isMap(mapping)) {
      return;
    }

    if (sizing.open.has(mapping)) {
      throw new Error("A merge key merges a mapping into itself");
    }
  }
};

// Each container is sized once, so a chain of anchors that doubles at every
// step costs linear time to measure. An alias inside its own anchor counts
// once, as the tag scan does. compose-go puts the mapping in place of the
// alias in `<<: *x` before go-yaml reads it (`loader/reset.go:235-244`), so
// those values count as written. The aliases in `<<: [*a, *b]` stay aliases.
const expandedSize = (node: Node | Pair, sizing: Sizing): Expansion => {
  if (isPair(node)) {
    const key = isNode(node.key) ? expandedSize(node.key, sizing) : NO_VALUES;

    if (!isNode(node.value)) {
      return key;
    }

    if (!isMergeKey(node.key)) {
      return addExpansions(key, expandedSize(node.value, sizing));
    }

    refuseMergeCycle(node.value, sizing);

    const merged = resolveNode(node.value, sizing.targets);

    return addExpansions(
      key,
      merged === undefined ? ONE_VALUE : expandedSize(merged, sizing)
    );
  }

  if (isAlias(node)) {
    const target = sizing.targets.get(node);

    if (target === undefined || sizing.open.has(target)) {
      return ONE_VALUE;
    }

    const { values } = expandedSize(target, sizing);

    return { repeated: values, values: values + 1 };
  }

  if (!isCollection(node) || sizing.open.has(node)) {
    return ONE_VALUE;
  }

  const known = sizing.sizes.get(node);

  if (known !== undefined) {
    return known;
  }

  sizing.open.add(node);
  let size = ONE_VALUE;

  for (const item of node.items) {
    if (isNode(item) || isPair(item)) {
      size = addExpansions(size, expandedSize(item, sizing));
    }
  }

  sizing.open.delete(node);
  sizing.sizes.set(node, size);

  return size;
};

const checkAliasing = (doc: Document, targets: AliasTargets) => {
  const { repeated, values } =
    doc.contents === null
      ? NO_VALUES
      : expandedSize(doc.contents, {
          open: new Set(),
          sizes: new Map(),
          targets,
        });

  // A deep enough chain of anchors expands past the largest number, and
  // this refuses it before the share is computed.
  if (values > MAX_EXPANDED_VALUES) {
    throw new Error(
      `The file expands to more than ${MAX_EXPANDED_VALUES.toLocaleString("en-US")} values once its aliases and merge keys are applied`
    );
  }

  const allowedShare = allowedRepeatedShare(values);

  const isRefused =
    repeated > UNCHECKED_REPEATED_VALUES &&
    values > UNCHECKED_VALUES &&
    repeated / values > allowedShare;

  if (isRefused) {
    const percent = Number((allowedShare * 100).toFixed(1));

    throw new Error(
      `The file's aliases repeat ${repeated.toLocaleString("en-US")} of its ${values.toLocaleString("en-US")} values, more than the ${percent}% that Compose's YAML decoder allows`
    );
  }
};

// The keys whose values carry a merge tag. Paths below a sequence never
// match a base value (`loader/reset.go:307-316`), so a sequence has none.
const mergeTaggedKeys = (
  container: YAMLMap | YAMLSeq,
  targets: AliasTargets
): string[] =>
  isMap(container)
    ? container.items.flatMap((pair) =>
        isNode(pair.value) && isMergeTag(tagOf(pair.value, targets))
          ? [keyOf(pair)]
          : []
      )
    : [];

// The children to look inside, keyed by their mapping key, or by null in a
// sequence. compose-go does not look inside an `!override` value
// (`loader/reset.go:115-118`).
const untaggedChildren = (
  container: YAMLMap | YAMLSeq,
  targets: AliasTargets
): [string | null, Node][] => {
  const children: [string | null, Node][] = isMap(container)
    ? container.items.flatMap((pair) =>
        isNode(pair.value) ? [[keyOf(pair), pair.value]] : []
      )
    : container.items.flatMap((item) => (isNode(item) ? [[null, item]] : []));

  return children.filter(([, child]) => !isMergeTag(tagOf(child, targets)));
};

const scanTags = (node: Node | undefined, scan: TagScan): ComposePath[] => {
  const target = resolveNode(node, scan.targets);

  if (!(isMap(target) || isSeq(target)) || scan.open.has(target)) {
    return [];
  }

  const cached = scan.found.get(target);

  if (cached !== undefined) {
    countTagged(scan, cached.length);

    return cached;
  }

  scan.open.add(target);
  const paths: ComposePath[] = [];

  for (const key of mergeTaggedKeys(target, scan.targets)) {
    countTagged(scan, 1);
    paths.push([key]);
  }

  dropResetValues(target, scan.targets);

  for (const [key, child] of untaggedChildren(target, scan.targets)) {
    const below = scanTags(child, scan);

    if (key === null) {
      continue;
    }

    // compose-go drops the `<<` of a merge key from the path
    // (`loader/reset.go:106-109`).
    for (const path of below) {
      paths.push(key === MERGE_KEY ? path : [key, ...path]);
    }
  }

  scan.open.delete(target);
  scan.found.set(target, paths);

  return paths;
};

// One YAML document of a Compose file, read as compose-go reads it.
const readDocument = (
  doc: Document,
  filepath: string,
  lineCounter: LineCounter
): Omit<ComposeFile, "documents"> => {
  let document: unknown;
  let replacedPaths: ComposePath[];

  try {
    const [firstError] = doc.errors;

    if (firstError !== undefined) {
      throw firstError;
    }

    const targets = findAliasTargets(doc);

    replacedPaths = scanTags(doc.contents ?? undefined, {
      found: new Map(),
      open: new Set(),
      tagged: 0,
      targets,
    });
    // Counted after the scan has dropped the `!reset` values, as compose-go
    // counts them.
    checkAliasing(doc, targets);
    document = toJsValue(doc, targets);
  } catch (error: unknown) {
    throw new ParseError({
      file: filepath,
      message: describeYamlError(error, lineCounter),
    });
  }

  // The document holds only scalar values, arrays and objects, so no YAML
  // text reaches this error.
  if (!isComposeValue(document)) {
    throw new ParseError({
      file: filepath,
      message: "The YAML holds a value a Compose file cannot contain",
    });
  }

  return { document, replacedPaths };
};

// Records a key of a mapping and says whether the mapping had it already. A
// `!!binary` key counts as it is written, because go-yaml looks for repeats
// before it decodes a key, so it can set a plain key again. Any other key counts
// by its value, and a NaN key equals no other, as NaN !== NaN.
const isRepeated = (key: Scalar, keys: Set<unknown>): boolean => {
  const compared = isBinary(key) ? key.source : key.value;

  if (keys.has(compared)) {
    return true;
  }

  if (!Number.isNaN(compared)) {
    keys.add(compared);
  }

  return false;
};

// The first key that repeats an earlier key of its mapping, at the later
// key, in document order. yaml counts two scalar keys the same when their
// values are strictly equal. In a flow mapping yaml reported a repeat inside a
// value before the repeated key that holds it. This reports the key, as
// Compose does.
const findDuplicateKey = (node: Node): Scalar | undefined => {
  const keys = new Set<unknown>();
  const items: unknown[] = isCollection(node) ? node.items : [];

  for (const item of items) {
    const key = isPair(item) && isScalar(item.key) ? item.key : undefined;

    if (key !== undefined && isRepeated(key, keys)) {
      return key;
    }

    for (const child of isPair(item) ? [item.key, item.value] : [item]) {
      const found = isNode(child) ? findDuplicateKey(child) : undefined;

      if (found !== undefined) {
        return found;
      }
    }
  }

  return undefined;
};

// yaml's error for a duplicate key.
const duplicateKeyError = (key: Scalar): YAMLParseError => {
  const offset = key.range?.[0] ?? 0;

  return new YAMLParseError(
    [offset, offset + 1],
    "DUPLICATE_KEY",
    "Map keys must be unique"
  );
};

/**
 * Reads a Compose file the way compose-go loads it. A file with several YAML
 * documents is loaded one document at a time, each merged over the ones
 * before it as an override file is (compose-go `loader/loader.go`
 * `loadDocuments`), so the paths each document tags are kept for the files
 * merged over it.
 */
export const readComposeFile = (
  content: string,
  filepath: string
): ComposeFile => {
  let loaded: ComposeFile = {
    document: null,
    documents: [],
    replacedPaths: [],
  };

  const {
    documents: docs,
    lineCounter,
    text,
  } = parseComposeYaml(content, { customTags: COMPOSE_TAGS });

  // An error of the yaml package says more about a broken file.
  const otherReading = docs.every((doc) => doc.errors.length === 0)
    ? findOtherReading({ lineCounter, text })
    : undefined;

  if (otherReading !== undefined) {
    throw new ParseError({ file: filepath, message: otherReading });
  }

  for (const [index, doc] of docs.entries()) {
    const duplicate =
      doc.contents === null ? undefined : findDuplicateKey(doc.contents);

    // yaml places an empty key's error where the text before the key ends,
    // which the key's node does not record.
    const isEmpty = duplicate?.range?.[0] === duplicate?.range?.[1];

    if (duplicate !== undefined && doc.errors.length === 0 && !isEmpty) {
      doc.errors.push(duplicateKeyError(duplicate));
    } else if (duplicate !== undefined) {
      // Only yaml's own check puts the duplicate among its other errors in
      // yaml's order, or places an empty key. The file is rejected either way.
      const { documents: checked } = parseComposeYaml(content, {
        customTags: COMPOSE_TAGS,
        uniqueKeys: true,
      });

      doc.errors = checked[index]?.errors ?? doc.errors;
    }

    const next = readDocument(doc, filepath, lineCounter);

    // compose-go `loader/loader.go` `prepare`. An empty or comment-only
    // document, such as one a trailing `---` opens, is not one either.
    if (docs.length > 1 && !isComposeMapping(next.document)) {
      throw new ParseError({
        file: filepath,
        message: `YAML document ${index + 1} of ${docs.length} is not a mapping. Compose needs every document of a file to be one`,
      });
    }

    loaded = {
      document: overlayCompose(loaded, next),
      documents: [...loaded.documents, next.document],
      replacedPaths: [...loaded.replacedPaths, ...next.replacedPaths],
    };
  }

  return loaded;
};

export const parseCompose = (content: string, filepath: string): ComposeValue =>
  readComposeFile(content, filepath).document;

const isSequenceIndex = (segment: string | number): segment is number =>
  typeof segment === "number";

// The mappings a merge key's value names, in the order yaml merges them.
const mergedMappings = (value: Node, targets: AliasTargets): YAMLMap[] => {
  const source = resolveNode(value, targets);
  const items = isSeq(source) ? source.items : [source];

  return items.flatMap((item) => {
    const mapping = isNode(item) ? resolveNode(item, targets) : undefined;

    return isMap(mapping) ? [mapping] : [];
  });
};

// `key` is a scalar, or an alias that stands for one.
interface WrittenPair {
  key: Node;
  value: Node | null;
}

// A mapping's merge keys and its own keys, the last pair for each name. Compose
// drops a pair with a `!reset` value. The pairs with either tag stand by the name
// in the path of the tag, where Compose deletes what earlier files set.
interface KeyIndex {
  kept: Map<string, WrittenPair>;
  merges: { key: Scalar; value: Node }[];
  tagged: Map<string, WrittenPair>;
}

// Built once per mapping, so finding each key of a large mapping takes
// constant time, not time in its size.
const keyIndexes = new WeakMap<YAMLMap, KeyIndex>();

const keyIndexOf = (map: YAMLMap, targets: AliasTargets): KeyIndex => {
  const cached = keyIndexes.get(map);

  if (cached !== undefined) {
    return cached;
  }

  const index: KeyIndex = { kept: new Map(), merges: [], tagged: new Map() };

  for (const { key, value } of map.items) {
    const node = isNode(value) ? value : null;
    const name = isNode(key) ? resolveNode(key, targets) : undefined;

    if (isMergeKey(key)) {
      if (node !== null) {
        index.merges.push({ key, value: node });
      }
    } else if (isNode(key) && isScalar(name)) {
      const pair = { key, value: node };
      const tag = tagOf(node ?? undefined, targets);

      if (isMergeTag(tag)) {
        index.tagged.set(keyOf(pair), pair);
      }

      if (tag !== RESET_TAG) {
        index.kept.set(String(name.value), pair);
      }
    }
  }

  keyIndexes.set(map, index);

  return index;
};

// `isNamed` says whether the path of a tag has the name of the key too. `merge`
// is the mapping's own merge key when the key came through one.
interface FoundPair extends WrittenPair {
  isNamed: boolean;
  merge: Scalar | null;
}

// The key node and value that set a key, looked up as yaml merges: the
// mapping's own keys first, then each merged mapping in order. The path of a
// tag leaves out a merge key, but not the index in a list of merged mappings.
const findKey = (
  map: YAMLMap,
  key: string,
  targets: AliasTargets,
  kind: "kept" | "tagged"
): FoundPair | null => {
  const index = keyIndexOf(map, targets);
  const pair = index[kind].get(key);

  if (pair !== undefined) {
    return { ...pair, isNamed: keyOf(pair) === key, merge: null };
  }

  for (const { key: merge, value } of index.merges) {
    const isListed = isSeq(resolveNode(value, targets));

    for (const mapping of mergedMappings(value, targets)) {
      const found = findKey(mapping, key, targets, kind);

      if (found !== null) {
        return { ...found, isNamed: found.isNamed && !isListed, merge };
      }
    }
  }

  return null;
};

// A YAML document and what its aliases name.
interface Source {
  doc: Document;
  targets: AliasTargets;
}

// A value one YAML document writes at a path, its aliases followed. A tag in it
// has the same path only when `isNamed`: each key on the way is written by its
// name. `via` is the offset of the merge key the path came through in that
// document: a finding anywhere below it points there, so a line ignore in the
// service that merges it covers it.
interface Written extends Source {
  isNamed: boolean;
  node: Node;
  via: number | null;
}

const writtenAt = (
  node: Node,
  { doc, targets }: Source,
  { isNamed, via }: Pick<Written, "isNamed" | "via">
): Written | undefined => {
  const resolved = resolveNode(node, targets);

  return resolved === undefined
    ? undefined
    : { doc, isNamed, node: resolved, targets, via };
};

const isSameKind = (left: Node, right: Node): boolean =>
  (isMap(left) && isMap(right)) || (isSeq(left) && isSeq(right));

// The values Compose merges at a path, oldest first, once `next` is merged
// over them (compose-overlay `mergeValue`): a null keeps them, and a rule
// that replaces, or two values of another kind than the rule merges,
// replace them.
const mergeWritten = (
  values: Written[],
  next: Written,
  rule?: MergeRule
): Written[] => {
  if (isScalar(next.node) && next.node.value === null) {
    return values;
  }

  const [first] = values;

  if (first === undefined || rule?.merge === "replace") {
    return [next];
  }

  // These rules merge a list with a mapping, or a string with either.
  const mergesForms = rule?.merge !== undefined && rule.merge !== "logging";

  return mergesForms || isSameKind(first.node, next.node)
    ? [...values, next]
    : [next];
};

// The key or item a step lands on, and the values Compose merges below it.
interface Step {
  offset: number | null;
  values: Written[];
}

const NOT_FOUND: Step = { offset: null, values: [] };

const isKept = (entry: unknown, targets: AliasTargets): entry is Node =>
  isNode(entry) && tagOf(entry, targets) !== RESET_TAG;

// The last item of a list of names or `KEY=VALUE` entries that sets `key`.
const findListedKey = (
  list: YAMLSeq,
  key: string,
  targets: AliasTargets
): Node | undefined =>
  list.items.findLast((entry): entry is Node => {
    const item = isKept(entry, targets) ? resolveNode(entry, targets) : null;

    return (
      isScalar(item) &&
      typeof item.value === "string" &&
      item.value.split("=", 1)[0] === key
    );
  });

interface Found {
  child: Written | undefined;
  offset: number | null;
}

// Where one value writes a key, and the value it writes there.
const findPair = (
  value: Written,
  map: YAMLMap,
  key: string,
  kind: "kept" | "tagged"
): Found | null => {
  const pair = findKey(map, key, value.targets, kind);

  if (pair === null) {
    return null;
  }

  const via = value.via ?? pair.merge?.range?.[0] ?? null;
  const isNamed = value.isNamed && pair.isNamed;

  return {
    child:
      pair.value === null
        ? undefined
        : writtenAt(pair.value, value, { isNamed, via }),
    offset: via ?? pair.key.range?.[0] ?? null,
  };
};

// The same in a list of names or `KEY=VALUE` entries, where the entry for a key
// stands for the key.
const findEntry = (
  value: Written,
  list: YAMLSeq,
  key: string
): Found | null => {
  const entry = findListedKey(list, key, value.targets);

  return entry === undefined
    ? null
    : {
        child: writtenAt(entry, value, value),
        offset: value.via ?? entry.range?.[0] ?? null,
      };
};

// The key where the last document that has it writes it, and the values
// Compose merges below it. A `!reset` or `!override` value deletes what the
// documents before it set (compose-go `loader/reset.go:285-324`), and a
// `!reset` value is itself dropped. A `!reset` key stays findable: the
// runner reports a reset setting at its key. A null keeps the values before it,
// so the key is still that of the last one.
const stepIntoKey = (
  values: Written[],
  segment: string | number,
  rules: { parent: MergeRule | undefined; child: MergeRule | undefined }
): Step => {
  const key = String(segment);

  // Compose merges the lists of these rules as a mapping.
  const keyed =
    rules.parent?.merge === "keyValue" || rules.parent?.merge === "mapping";

  let offset: number | null = null;
  let below: Written[] = [];

  for (const value of values) {
    const { node } = value;
    const tagged = isMap(node) ? findPair(value, node, key, "tagged") : null;

    if (tagged?.child?.isNamed === true) {
      ({ offset } = tagged);
      below = [];
    }

    const listed = isSeq(node) && keyed ? findEntry(value, node, key) : null;
    const found = isMap(node) ? findPair(value, node, key, "kept") : listed;

    if (found === null) {
      continue;
    }

    const { child } = found;

    const merged =
      child === undefined ? below : mergeWritten(below, child, rules.child);

    if (merged !== below || below.length === 0) {
      ({ offset } = found);
    }

    below = merged;
  }

  return offset === null ? NOT_FOUND : { offset, values: below };
};

interface Item {
  entry: Node;
  source: Written;
  value: ComposeValue;
}

// The items one value adds to a list, or undefined when it is no list. A
// string stands for a list of itself where Compose merges it as one. The
// parsed document has no `!reset` items, so they take no index.
const itemsOf = (
  value: Written,
  rule: MergeRule | undefined,
  compared: boolean
): Item[] | undefined => {
  const item = (entry: Node): Item => {
    const js: unknown = compared ? entry.toJS(value.doc) : null;

    return { entry, source: value, value: isComposeValue(js) ? js : null };
  };

  if (isSeq(value.node)) {
    return value.node.items.flatMap((entry) =>
      isKept(entry, value.targets) ? [item(entry)] : []
    );
  }

  return isScalar(value.node) && rule?.merge === "sequence"
    ? [item(value.node)]
    : undefined;
};

// The items of the merged list at `path`, merged as compose-overlay
// `mergeValue` merges them.
const stepIntoItem = (
  values: Written[],
  index: number,
  path: readonly (string | number)[]
): Step => {
  const rule = mergeRuleAt(path);
  const lists: Item[][] = [];

  for (const value of values) {
    const own = itemsOf(value, rule, values.length > 1);

    if (own === undefined) {
      return NOT_FOUND;
    }

    lists.push(own);
  }

  const items = mergeEntries(lists, (item) => item.value, path);
  const found = items[index];

  if (found === undefined) {
    return NOT_FOUND;
  }

  const { entry, source } = found;
  const below = writtenAt(entry, source, source);

  return {
    offset: source.via ?? entry.range?.[0] ?? null,
    values: below === undefined ? [] : [below],
  };
};

/**
 * Builds a {@link ComposeLocator} over the same source text a compose object
 * was parsed from, so rules can attach line numbers to their diagnostics.
 * In a file with several YAML documents, a path resolves where the document
 * that gives it its merged value writes it.
 *
 * A key pulled in via a YAML merge key (`<<: *anchor`) resolves to the line
 * of that merge key, as does any path that continues inside it, so the
 * finding lands in the service that merges it and a line ignore there
 * covers it.
 */
export const createComposeLocator = (content: string): ComposeLocator => {
  const { documents, lineCounter } = parseComposeYaml(content);

  let roots: Written[] = [];
  const documentRoots: Written[][] = [];

  for (const doc of documents) {
    const root =
      doc.contents === null
        ? undefined
        : writtenAt(
            doc.contents,
            { doc, targets: findAliasTargets(doc) },
            { isNamed: true, via: null }
          );

    documentRoots.push(root === undefined ? [] : [root]);

    if (root !== undefined) {
      roots = mergeWritten(roots, root);
    }
  }

  // The offset of the last key or item on the path, or null when the path
  // leaves the documents or that node has no position.
  const findOffset = (
    path: readonly (string | number)[],
    values: Written[]
  ): number | null => {
    let step: Step = { offset: null, values };

    for (const [depth, segment] of path.entries()) {
      const parent = path.slice(0, depth);

      step =
        isSequenceIndex(segment) &&
        !step.values.every((value) => isMap(value.node))
          ? stepIntoItem(step.values, segment, parent)
          : stepIntoKey(step.values, segment, {
              child: mergeRuleAt(path.slice(0, depth + 1)),
              parent: mergeRuleAt(parent),
            });

      if (step.offset === null) {
        return null;
      }
    }

    return step.offset;
  };

  return (path, document) => {
    const offset = findOffset(
      path,
      document === undefined ? roots : (documentRoots[document] ?? [])
    );

    return offset === null ? undefined : lineCounter.linePos(offset).line;
  };
};
