import type { Document, Node, Pair, Scalar, YAMLMap, YAMLSeq } from "yaml";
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
import type { ComposeLocator, ComposeText, ComposeValue } from "../types/index";
import type { MergeRule } from "./compose-overlay";
import {
  mergeEntries,
  mergeRuleAt,
  newOwnedValues,
  overlayCompose,
} from "./compose-overlay";
import { findKeys, isText, placeText } from "./compose-text";
import { isComposeMapping, isComposeValue } from "./compose-value";
import type { YamlText } from "./go-yaml";
import { isBinary, parseComposeYaml } from "./go-yaml";
import { refuseBrokenDockerfiles } from "./inline-dockerfile";
import { checkDepth } from "./yaml-depth";
import { findOtherReading } from "./yaml-other-reading";
import type { AliasTargets } from "./yaml-to-js";
import {
  findAliasTargets,
  isMergeKey,
  nodeError,
  nodeOrNull,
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

const skipGap = (text: string, offset: number): number => {
  GAP_RE.lastIndex = offset;
  GAP_RE.test(text);

  return GAP_RE.lastIndex;
};

// yaml quotes the text it could not read, and that text can be a secret: it
// reads a password that starts with `|`, `*` or `!` as a block, an alias or a
// tag. The message reaches --json output and PR comments, so it names the
// line and column and leaves the quote out.
const describeYamlError = (
  cause: unknown,
  { lineCounter, text }: YamlText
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
    cause.code === "NON_STRING_KEY" ? skipGap(text, start) : start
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

const COMPOSE_TAGS = [RESET_TAG, OVERRIDE_TAG].map((tag) => ({
  resolve: (source: string): string | null => (source === "" ? null : source),
  tag,
}));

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

// A key whose value carries a merge tag. `path` starts below the container it
// was found in. `offset` is where the key stands, or the first merge key on the
// way to it.
interface TaggedKey {
  offset: number | null;
  path: ComposePath;
}

interface TagScan {
  // The tagged keys below each container, kept so an alias replays them
  // at every place it is used, as compose-go's `cachedResolve` does.
  found: Map<Node, TaggedKey[]>;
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

const offsetOf = (node: Node | null): number | null => node?.range?.[0] ?? null;

// The keys of a mapping whose own values carry a merge tag.
const ownTaggedKeys = (map: YAMLMap, targets: AliasTargets): TaggedKey[] =>
  map.items.flatMap((pair) =>
    isNode(pair.value) && isMergeTag(tagOf(pair.value, targets))
      ? [{ offset: offsetOf(nodeOrNull(pair, "key")), path: [keyOf(pair)] }]
      : []
  );

// A tagged key below a pair, as the mapping that holds the pair names it.
// compose-go drops the `<<` of a merge key from a path, but not from the start of
// one (`loader/reset.go:106-109`). A path that starts with it, from a merge
// key at the top of the document, names no setting.
const throughPair = (pair: Pair, { offset, path }: TaggedKey): TaggedKey => {
  const name = keyOf(pair);

  return {
    offset: name === MERGE_KEY ? offsetOf(nodeOrNull(pair, "key")) : offset,
    path: [name, ...(path[0] === MERGE_KEY ? path.slice(1) : path)],
  };
};

// Finds the tagged keys below a node and drops its `!reset` values. compose-go
// does not look inside an `!override` value (`loader/reset.go:115-118`), so a
// `!reset` value stays there.
const scanTags = (node: Node | null, scan: TagScan): TaggedKey[] => {
  const target = resolveNode(node ?? undefined, scan.targets);

  if (
    !(isMap(target) || isSeq(target)) ||
    isMergeTag(target.tag) ||
    scan.open.has(target)
  ) {
    return [];
  }

  const cached = scan.found.get(target);

  if (cached !== undefined) {
    countTagged(scan, cached.length);

    return cached;
  }

  const tagged = isMap(target) ? ownTaggedKeys(target, scan.targets) : [];

  countTagged(scan, tagged.length);
  dropResetValues(target, scan.targets);
  scan.open.add(target);

  // A path below a sequence never matches a base value
  // (`loader/reset.go:307-316`), so a sequence has none.
  for (const item of isSeq(target) ? target.items : []) {
    scanTags(isNode(item) ? item : null, scan);
  }

  for (const pair of isMap(target) ? target.items : []) {
    for (const key of scanTags(nodeOrNull(pair, "value"), scan)) {
      tagged.push(throughPair(pair, key));
    }
  }

  scan.open.delete(target);
  scan.found.set(target, tagged);

  return tagged;
};

const scanDocument = (doc: Document, targets: AliasTargets): TaggedKey[] =>
  scanTags(doc.contents, {
    found: new Map(),
    open: new Set(),
    tagged: 0,
    targets,
  });

// One YAML document of a Compose file, read as compose-go reads it.
const readDocument = (
  doc: Document,
  filepath: string,
  yamlText: YamlText
): Omit<ComposeFile, "documents"> => {
  let document: unknown;
  let replacedPaths: ComposePath[];

  try {
    const [firstError] = doc.errors;

    if (firstError !== undefined) {
      throw firstError;
    }

    const targets = findAliasTargets(doc);

    checkDepth(doc, targets);
    replacedPaths = scanDocument(doc, targets).map(({ path }) => path);
    // Counted after the scan has dropped the `!reset` values, as compose-go
    // counts them.
    checkAliasing(doc, targets);
    document = toJsValue(doc, targets);
  } catch (error: unknown) {
    throw new ParseError({
      file: filepath,
      message: describeYamlError(error, yamlText),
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
  const documents: ComposeValue[] = [];
  const replacedPaths: ComposePath[] = [];
  const owned = newOwnedValues();
  let document: ComposeValue = null;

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

    const next = readDocument(doc, filepath, { lineCounter, text });

    // compose-go `loader/loader.go` `prepare`. An empty or comment-only
    // document, such as one a trailing `---` opens, is not one either.
    if (docs.length > 1 && !isComposeMapping(next.document)) {
      throw new ParseError({
        file: filepath,
        message: `YAML document ${index + 1} of ${docs.length} is not a mapping. Compose needs every document of a file to be one`,
      });
    }

    document = overlayCompose({ document }, next, owned);
    documents.push(next.document);

    for (const path of next.replacedPaths) {
      replacedPaths.push(path);
    }
  }

  refuseBrokenDockerfiles(document, filepath);

  return { document, documents, replacedPaths };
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

// `merge` is the mapping's own merge key when the key came through one.
interface FoundPair extends WrittenPair {
  merge: Scalar | null;
}

type KeyIndex = ReadonlyMap<string, FoundPair>;

// Built once per mapping, so finding each key of a large mapping takes
// constant time, not time in its size.
const keyIndexes = new WeakMap<YAMLMap, KeyIndex>();

interface MergedValue {
  key: Scalar;
  value: Node;
}

// A mapping's own keys, the last pair for each name, and its merge keys.
interface MappingPairs {
  merges: MergedValue[];
  own: Map<string, FoundPair>;
}

const readPairs = (map: YAMLMap, targets: AliasTargets): MappingPairs => {
  const merges: MergedValue[] = [];
  const own = new Map<string, FoundPair>();

  for (const { key, value } of map.items) {
    const node = isNode(value) ? value : null;
    const name = isNode(key) ? resolveNode(key, targets) : undefined;

    if (isMergeKey(key)) {
      if (node !== null) {
        merges.push({ key, value: node });
      }
    } else if (isNode(key) && isScalar(name)) {
      own.set(String(name.value), { key, merge: null, value: node });
    }
  }

  return { merges, own };
};

// The key node and value that set each key, looked up as yaml merges: the
// mapping's own keys first, then each merged mapping in order.
const keyIndexOf = (map: YAMLMap, targets: AliasTargets): KeyIndex => {
  const cached = keyIndexes.get(map);

  if (cached !== undefined) {
    return cached;
  }

  const { merges, own: index } = readPairs(map, targets);

  for (const { key: merge, value } of merges) {
    const inherited = mergedMappings(value, targets).flatMap((mapping) => [
      ...keyIndexOf(mapping, targets),
    ]);

    for (const [name, pair] of inherited) {
      if (!index.has(name)) {
        index.set(name, { ...pair, merge });
      }
    }
  }

  keyIndexes.set(map, index);

  return index;
};

// A YAML document, its place in the file, and what its aliases name.
interface Source {
  doc: Document;
  index: number;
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
  { doc, index, targets }: Source,
  via: number | null
): Written | undefined => {
  const resolved = resolveNode(node, targets);

  return resolved === undefined
    ? undefined
    : { doc, index, node: resolved, targets, via };
};

const isSameKind = (left: Node, right: Node): boolean =>
  (isMap(left) && isMap(right)) || (isSeq(left) && isSeq(right));

// What `next` does to the values Compose merges at a path, of which `first` is
// the oldest (compose-overlay `mergeValue`): a null keeps them, and a rule
// that replaces, or two values of another kind than the rule merges, replace
// them.
const mergeOf = (
  first: Written | undefined,
  next: Written | undefined,
  rule?: MergeRule
): "add" | "keep" | "replace" => {
  if (next === undefined || (isScalar(next.node) && next.node.value === null)) {
    return "keep";
  }

  if (first === undefined || rule?.merge === "replace") {
    return "replace";
  }

  // These rules merge a list with a mapping, or a string with either.
  const mergesForms = rule?.merge !== undefined && rule.merge !== "logging";

  return mergesForms || isSameKind(first.node, next.node) ? "add" : "replace";
};

// The key or item a step lands on, and the values Compose merges below it.
interface Step {
  offset: number | null;
  values: Written[];
}

const NOT_FOUND: Step = { offset: null, values: [] };

// Built once per list, as `keyIndexes` is per mapping.
const listedKeys = new WeakMap<YAMLSeq, ReadonlyMap<string, Node>>();

// The entries of a list of names or `KEY=VALUE` texts, by key. The last entry
// that sets a key counts.
const listedKeysOf = (
  list: YAMLSeq,
  targets: AliasTargets
): ReadonlyMap<string, Node> => {
  const cached = listedKeys.get(list);

  if (cached !== undefined) {
    return cached;
  }

  const entries = new Map<string, Node>();

  for (const entry of list.items) {
    const item = isNode(entry) ? resolveNode(entry, targets) : null;

    if (isNode(entry) && isText(item)) {
      entries.set(item.value.split("=", 1)[0] ?? "", entry);
    }
  }

  listedKeys.set(list, entries);

  return entries;
};

interface Found {
  child: Written | undefined;
  offset: number | null;
}

// Where one value writes a key, and the value it writes there.
const findPair = (value: Written, map: YAMLMap, key: string): Found | null => {
  const pair = keyIndexOf(map, value.targets).get(key);

  if (pair === undefined) {
    return null;
  }

  const via = value.via ?? offsetOf(pair.merge);

  return {
    child: pair.value === null ? undefined : writtenAt(pair.value, value, via),
    offset: via ?? offsetOf(pair.key),
  };
};

// The same in a list of names or `KEY=VALUE` entries, where the entry for a key
// stands for the key.
const findEntry = (
  value: Written,
  list: YAMLSeq,
  key: string
): Found | null => {
  const entry = listedKeysOf(list, value.targets).get(key);

  return entry === undefined
    ? null
    : {
        child: writtenAt(entry, value, value.via),
        offset: value.via ?? offsetOf(entry),
      };
};

// The key where the last document that has it writes it, and the values
// Compose merges below it. A null keeps the values before it, so the key is
// still that of the last one.
const stepIntoKey = (
  values: readonly Written[],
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
    const listed = isSeq(node) && keyed ? findEntry(value, node, key) : null;
    const found = isMap(node) ? findPair(value, node, key) : listed;

    if (found === null) {
      continue;
    }

    const { child } = found;
    const merge = mergeOf(below[0], child, rules.child);

    if (merge !== "keep" || below.length === 0) {
      ({ offset } = found);
    }

    if (child !== undefined && merge === "add") {
      below.push(child);
    } else if (child !== undefined && merge === "replace") {
      below = [child];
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
// string stands for a list of itself where Compose merges it as one.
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
      isNode(entry) ? [item(entry)] : []
    );
  }

  return isScalar(value.node) && rule?.merge === "sequence"
    ? [item(value.node)]
    : undefined;
};

// The items of the merged list at `path`, merged as compose-overlay
// `mergeValue` merges them, or none when one of the values is no list.
const itemsAt = (
  values: readonly Written[],
  path: readonly (string | number)[]
): Item[] => {
  const rule = mergeRuleAt(path);
  const lists: Item[][] = [];

  for (const value of values) {
    const own = itemsOf(value, rule, values.length > 1);

    if (own === undefined) {
      return [];
    }

    lists.push(own);
  }

  return mergeEntries(lists, (item) => item.value, path);
};

const stepIntoItem = (found: Item | undefined): Step => {
  if (found === undefined) {
    return NOT_FOUND;
  }

  const { entry, source } = found;
  const below = writtenAt(entry, source, source.via);

  return {
    offset: source.via ?? offsetOf(entry),
    values: below === undefined ? [] : [below],
  };
};

// Where a document tags a path with `!reset` or `!override`.
interface Tag {
  index: number;
  offset: number | null;
}

// The last tag at each path. A path is the keys from the root of the tree.
interface TagTree {
  below: Map<string, TagTree>;
  tag: Tag | null;
}

const newTagTree = (): TagTree => ({ below: new Map(), tag: null });

const addTag = (tree: TagTree, path: ComposePath, tag: Tag): void => {
  let place = tree;

  for (const key of path) {
    const next = place.below.get(key) ?? newTagTree();

    place.below.set(key, next);
    place = next;
  }

  place.tag = tag;
};

// The values that Compose merges at a path, and the tags beside them. What a
// path needs is worked out once: findings share most of their path, and many
// documents or items stand below one part of it.
interface Place extends Step {
  below: Map<string | number, Place>;
  isMapping: boolean;
  items?: Item[];
  keyed?: ReadonlyMap<string, Written[]>;
  path: readonly (string | number)[];
  tags: TagTree | undefined;
}

const newPlace = (
  step: Step,
  path: readonly (string | number)[],
  tags: TagTree | undefined
): Place => ({
  ...step,
  below: new Map(),
  isMapping: step.values.every(({ node }) => isMap(node)),
  path,
  tags,
});

// The values that write each key, in document order.
const valuesByKey = (
  values: readonly Written[]
): ReadonlyMap<string, Written[]> => {
  const keyed = new Map<string, Written[]>();

  for (const value of values) {
    const { node, targets } = value;
    const listed = isSeq(node) ? listedKeysOf(node, targets) : null;
    const names = isMap(node) ? keyIndexOf(node, targets) : listed;

    for (const name of names?.keys() ?? []) {
      const writers = keyed.get(name) ?? [];

      writers.push(value);
      keyed.set(name, writers);
    }
  }

  return keyed;
};

const stepInto = (place: Place, segment: string | number): Place => {
  const path = [...place.path, segment];
  const tags = place.tags?.below.get(String(segment));

  // A tag deletes what the documents before it set at its path (compose-go
  // `loader/reset.go:285-324`).
  const since = tags?.tag?.index ?? 0;
  const isKept = ({ index }: Written): boolean => index >= since;

  if (isSequenceIndex(segment) && !place.isMapping) {
    if (since === 0) {
      place.items ??= itemsAt(place.values, place.path);

      return newPlace(stepIntoItem(place.items[segment]), path, tags);
    }

    const kept = place.values.filter(isKept);

    if (!kept.every(({ node }) => isMap(node))) {
      const items = itemsAt(kept, place.path);

      return newPlace(stepIntoItem(items[segment]), path, tags);
    }
  }

  let writers = place.values;

  if (writers.length > 1) {
    place.keyed ??= valuesByKey(writers);
    writers = place.keyed.get(String(segment)) ?? [];
  }

  const rules = { child: mergeRuleAt(path), parent: mergeRuleAt(place.path) };

  return newPlace(
    stepIntoKey(writers.filter(isKept), segment, rules),
    path,
    tags
  );
};

// The offset of the last key or item on the path, or null when the path
// leaves the documents or that node has no position. A path that nothing sets
// any more is at its tag: the runner reports a reset setting there.
const findPlace = (path: readonly (string | number)[], root: Place): Place => {
  let place = root;

  for (const segment of path) {
    const next = place.below.get(segment) ?? stepInto(place, segment);

    place.below.set(segment, next);
    place = next;
  }

  return place;
};

const findOffset = (
  path: readonly (string | number)[],
  root: Place
): number | null => {
  const { offset, tags } = findPlace(path, root);

  return offset ?? tags?.tag?.offset ?? null;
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
  const views: Place[] = [];
  const mergedTags = newTagTree();
  let mergedRoots: Written[] = [];

  for (const [index, doc] of documents.entries()) {
    const targets = findAliasTargets(doc);
    const tags = newTagTree();

    for (const { offset, path } of scanDocument(doc, targets).toReversed()) {
      addTag(tags, path, { index, offset });
      addTag(mergedTags, path, { index, offset });
    }

    const root =
      doc.contents === null
        ? undefined
        : writtenAt(doc.contents, { doc, index, targets }, null);

    views.push(
      newPlace(
        { offset: null, values: root === undefined ? [] : [root] },
        [],
        tags
      )
    );

    const merge = mergeOf(mergedRoots[0], root);

    if (root !== undefined && merge === "add") {
      mergedRoots.push(root);
    } else if (root !== undefined && merge === "replace") {
      mergedRoots = [root];
    }
  }

  const merged = newPlace(
    { offset: null, values: mergedRoots },
    [],
    mergedTags
  );

  let textKeys: ReadonlyMap<Node, Node> | undefined;

  const locate: ComposeLocator = (path, document) => {
    const view = document === undefined ? merged : views[document];
    const offset = view === undefined ? null : findOffset(path, view);

    return offset === null ? undefined : lineCounter.linePos(offset).line;
  };

  // Services share a text through an alias, and it can be long.
  const places = new Map<Node, ComposeText>();

  const placeOf = (text: Scalar<string>): ComposeText => {
    textKeys ??= findKeys(documents);

    const place =
      places.get(text) ?? placeText(text, textKeys.get(text), lineCounter);

    places.set(text, place);

    return place;
  };

  locate.textAt = (path) => {
    const node = findPlace(path, merged).values.at(-1)?.node;

    return isText(node) ? placeOf(node) : undefined;
  };

  return locate;
};
