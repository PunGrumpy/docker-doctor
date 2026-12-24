import type {
  Document,
  Node,
  Pair,
  Scalar,
  Tags,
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
  LineCounter,
  parseAllDocuments,
  YAMLParseError,
} from "yaml";

import { ParseError } from "../errors";
import type { ComposeLocator, ComposeValue } from "../types/index";
import type { MergeRule } from "./compose-overlay";
import { mergeEntries, mergeRuleAt, overlayCompose } from "./compose-overlay";
import { isComposeMapping, isComposeValue } from "./compose-value";
import type { AliasTargets } from "./yaml-to-js";
import {
  findAliasTargets,
  isMergeKey,
  nodeError,
  resolveNode,
  toJsValue,
} from "./yaml-to-js";

// Where a message of yaml's starts to quote the file. One of them starts with
// the quote: `The !a! tag has no suffix`. A colon with a blank in front of it
// names the sign, as in `Missing , or : between flow map items`.
const YAML_QUOTE_RE =
  /(?<! ): |(?<=^Unsupported YAML version|^Invalid escape sequence) |^The (?=\S+ tag has no suffix)/u;

// yaml places an empty key before the blanks and comments that stand above it.
const GAP_RE = /(?:\s|#.*)*/uy;

const skipGap = (content: string, offset: number): number => {
  GAP_RE.lastIndex = offset;
  GAP_RE.test(content);

  return GAP_RE.lastIndex;
};

// The text of a file and where its lines start.
interface YamlText {
  content: string;
  lineCounter: LineCounter;
}

// yaml quotes the text it could not read, and that text can be a secret: it
// reads a password that starts with `|`, `*` or `!` as a block, an alias or a
// tag. The message reaches --json output and PR comments, so it names the
// line and column and leaves the quote out.
const describeYamlError = (
  cause: unknown,
  { content, lineCounter }: YamlText
): string => {
  // Any other error is one of this parser's own, and those quote nothing.
  if (!(cause instanceof YAMLParseError)) {
    return cause instanceof Error ? cause.message : String(cause);
  }

  const [said] = cause.message.split(YAML_QUOTE_RE, 1);
  // A tag with a broken escape, such as `!!%FF`, fails in the engine, and yaml
  // hands on the text of that error, which differs between engines.
  const message = said === "" || said === "URIError" ? "Unresolved tag" : said;
  const [start] = cause.pos;

  const { col, line } = lineCounter.linePos(
    cause.code === "NON_STRING_KEY" ? skipGap(content, start) : start
  );

  return `${message} at line ${line}, column ${col}`;
};

// Compose's merge tags (compose-go `loader/reset.go:111-118`). `!reset`
// drops the value from its own file, and both tags delete the value earlier
// files set at that path before this file merges over them. A tagged scalar
// keeps its source text, as go-yaml decodes a scalar with an unknown tag. An
// empty one is null.
const RESET_TAG = "!reset";
const OVERRIDE_TAG = "!override";

const COMPOSE_TAGS: Tags = [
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
    // `!!omap` and `!!pairs` make a pair of an item.
    container.items = container.items.filter((item) => {
      const value = isPair(item) ? item.value : item;

      return !(isNode(value) && tagOf(value, targets) === RESET_TAG);
    });

    return;
  }

  container.items = container.items.filter(
    (pair) => !(isNode(pair.value) && tagOf(pair.value, targets) === RESET_TAG)
  );
};

// With `merge: true`, yaml stores the value of a merge key as a symbol. Its
// source text is still `<<`.
const MERGE_KEY = "<<";

const keyOf = (pair: Pair): string => {
  if (!isScalar(pair.key)) {
    return "";
  }

  return pair.key.source === MERGE_KEY ? MERGE_KEY : String(pair.key.value);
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

// The value a node or an alias stands for. Compose refuses an alias to a value
// that holds the alias.
const sizedValue = (node: Node, sizing: Sizing): Node | undefined => {
  const value = resolveNode(node, sizing.targets);

  if (value !== undefined && sizing.open.has(value)) {
    throw nodeError(
      node,
      "BAD_ALIAS",
      "An alias refers to a value that contains it"
    );
  }

  return value;
};

// Each container is sized once, so a chain of anchors that doubles at every
// step costs linear time to measure. compose-go puts the mapping in place of
// the alias in `<<: *x` before go-yaml reads it (`loader/reset.go:235-244`),
// so those values count as written. The aliases in `<<: [*a, *b]` stay
// aliases.
const expandedSize = (node: Node | Pair, sizing: Sizing): Expansion => {
  if (isPair(node)) {
    const key = isNode(node.key) ? expandedSize(node.key, sizing) : NO_VALUES;

    if (!isNode(node.value)) {
      return key;
    }

    if (!isMergeKey(node.key)) {
      return addExpansions(key, expandedSize(node.value, sizing));
    }

    const merged = sizedValue(node.value, sizing);

    return addExpansions(
      key,
      merged === undefined ? ONE_VALUE : expandedSize(merged, sizing)
    );
  }

  if (isAlias(node)) {
    const target = sizedValue(node, sizing);

    // The builder refuses an alias that names nothing.
    if (target === undefined) {
      return ONE_VALUE;
    }

    const { values } = expandedSize(target, sizing);

    return { repeated: values, values: values + 1 };
  }

  if (!isCollection(node)) {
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
    : container.items.flatMap((item) => {
        const value = isPair(item) ? item.value : item;

        return isNode(value) ? [[null, value]] : [];
      });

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
  text: YamlText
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
      message: describeYamlError(error, text),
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

// Compose files rely on YAML 1.1 merge keys (`<<: *anchor`); yaml's default
// 1.2 schema leaves `<<` as a literal key without the merge option. yaml
// checks a key against every earlier key of its mapping, which takes time
// quadratic in the mapping's size, so readComposeFile checks keys itself.
export const parseDocuments = (
  content: string,
  options: {
    customTags?: Tags;
    lineCounter?: LineCounter;
    uniqueKeys?: boolean;
  } = {}
): Document[] => {
  const parsed = parseAllDocuments(content, {
    uniqueKeys: false,
    ...options,
    merge: true,
    prettyErrors: false,
  });

  return "empty" in parsed ? [] : parsed;
};

// Records a key of a mapping and says whether the mapping had it already. A
// NaN key equals no other, as NaN !== NaN.
const isRepeated = (key: Scalar, keys: Set<unknown>): boolean => {
  if (keys.has(key.value)) {
    return true;
  }

  if (!Number.isNaN(key.value)) {
    keys.add(key.value);
  }

  return false;
};

// The first key that repeats an earlier key of its mapping, at the later
// key, in document order. yaml counts two scalar keys the same when their
// values are strictly equal. Only a mapping is checked: a `!!pairs` list may
// repeat a key. In a flow mapping yaml reported a repeat inside a value
// before the repeated key that holds it. This reports the key, as Compose
// does.
const findDuplicateKey = (node: Node): Scalar | undefined => {
  const keys = new Set<unknown>();
  const items: unknown[] = isCollection(node) ? node.items : [];

  for (const item of items) {
    const key =
      isMap(node) && isPair(item) && isScalar(item.key) ? item.key : undefined;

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

  const lineCounter = new LineCounter();

  const docs = parseDocuments(content, {
    customTags: COMPOSE_TAGS,
    lineCounter,
  });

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
      const checked = parseDocuments(content, {
        customTags: COMPOSE_TAGS,
        uniqueKeys: true,
      });

      doc.errors = checked[index]?.errors ?? doc.errors;
    }

    const next = readDocument(doc, filepath, { content, lineCounter });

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

// A mapping's own keys, the first pair for each name, and its merge keys.
interface KeyIndex {
  merges: { key: Scalar; value: Node }[];
  own: Map<string, { key: Scalar; value: Node | null }>;
}

// Built once per mapping, so finding each key of a large mapping takes
// constant time, not time in its size.
const keyIndexes = new WeakMap<YAMLMap, KeyIndex>();

const keyIndexOf = (map: YAMLMap): KeyIndex => {
  const cached = keyIndexes.get(map);

  if (cached !== undefined) {
    return cached;
  }

  const index: KeyIndex = { merges: [], own: new Map() };

  for (const { key, value } of map.items) {
    if (isMergeKey(key)) {
      if (isNode(value)) {
        index.merges.push({ key, value });
      }
    } else if (isScalar(key) && !index.own.has(String(key.value))) {
      index.own.set(String(key.value), {
        key,
        value: isNode(value) ? value : null,
      });
    }
  }

  keyIndexes.set(map, index);

  return index;
};

// The key node and value that set a key, looked up as yaml merges: the
// mapping's own keys first, then each merged mapping in order. `merge` is
// the mapping's own merge key when the key came through one.
const findKey = (
  map: YAMLMap,
  key: string,
  targets: AliasTargets
): { key: Scalar; merge: Scalar | null; value: Node | null } | null => {
  const { merges, own } = keyIndexOf(map);
  const pair = own.get(key);

  if (pair !== undefined) {
    return { ...pair, merge: null };
  }

  for (const { key: mergeKey, value } of merges) {
    for (const mapping of mergedMappings(value, targets)) {
      const found = findKey(mapping, key, targets);

      if (found !== null) {
        return { ...found, merge: mergeKey };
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

// A value one YAML document writes at a path, its aliases followed. `via` is
// the offset of the merge key the path came through in that document: a
// finding anywhere below it points there, so a line ignore in the service
// that merges it covers it.
interface Written extends Source {
  node: Node;
  via: number | null;
}

const writtenAt = (
  node: Node,
  { doc, targets }: Source,
  via: number | null
): Written | undefined => {
  const resolved = resolveNode(node, targets);

  return resolved === undefined
    ? undefined
    : { doc, node: resolved, targets, via };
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

// Where one value writes a key, and the value it writes there. Where
// Compose merges a list of names or `KEY=VALUE` entries as a mapping
// (`keyed`), the entry for a key stands for the key.
const findWritten = (
  value: Written,
  key: string,
  keyed: boolean
): { child: Written | undefined; offset: number | null } | null => {
  let found: { at: Node; value: Node | null; via: number | null } | null = null;

  if (isMap(value.node)) {
    const pair = findKey(value.node, key, value.targets);

    found = pair && {
      at: pair.key,
      value: pair.value,
      via: value.via ?? pair.merge?.range?.[0] ?? null,
    };
  } else if (isSeq(value.node) && keyed) {
    const entry = findListedKey(value.node, key, value.targets);

    found =
      entry === undefined ? null : { at: entry, value: entry, via: value.via };
  }

  if (found === null) {
    return null;
  }

  const { at, via } = found;

  return {
    child:
      found.value === null ? undefined : writtenAt(found.value, value, via),
    offset: via ?? at.range?.[0] ?? null,
  };
};

// The key where the last document that has it writes it, and the values
// Compose merges below it. A `!reset` or `!override` value deletes what the
// documents before it set (compose-go `loader/reset.go:285-324`), and a
// `!reset` value is itself dropped. A `!reset` key stays findable: the
// runner reports a reset setting at its key.
const stepIntoKey = (
  values: Written[],
  segment: string | number,
  rules: { parent: MergeRule | undefined; child: MergeRule | undefined }
): Step => {
  const keyed =
    rules.parent?.merge === "keyValue" || rules.parent?.merge === "mapping";

  let offset: number | null = null;
  let below: Written[] = [];

  for (const value of values) {
    const found = findWritten(value, String(segment), keyed);

    if (found === null) {
      continue;
    }

    ({ offset } = found);

    const { child } = found;
    const tag = child?.node.tag;

    if (isMergeTag(tag)) {
      below = [];
    }

    if (tag !== RESET_TAG && child !== undefined) {
      below = mergeWritten(below, child, rules.child);
    }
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
  const below = writtenAt(entry, source, source.via);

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
  const lineCounter = new LineCounter();

  let roots: Written[] = [];
  const documentRoots: Written[][] = [];

  for (const doc of parseDocuments(content, { lineCounter })) {
    const root =
      doc.contents === null
        ? undefined
        : writtenAt(
            doc.contents,
            { doc, targets: findAliasTargets(doc) },
            null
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
