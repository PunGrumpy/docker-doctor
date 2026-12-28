import nodePath from "node:path";

import type { ComposeMapping, ComposeValue } from "../types/index";
import {
  fillSplitDefaults,
  resolveHostVariables,
} from "./compose-host-variables";
import type { ComposeFile, ComposePath } from "./compose-parser";
import {
  composeField,
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "./compose-value";
import { joinPaths } from "./posix-path";
import { splitVolumeSpec } from "./volume-spec";

const { posix } = nodePath;

// compose-go `cli/options.go:485` and `:488`, each in order of preference.
const BASE_FILE_NAMES = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yml",
  "docker-compose.yaml",
];

const OVERRIDE_FILE_NAMES = [
  "compose.override.yml",
  "compose.override.yaml",
  "docker-compose.override.yml",
  "docker-compose.override.yaml",
];

/** A base file and the override Compose merges over it by default. */
interface ComposeOverlay {
  base: string;
  override: string;
}

const pickByPreference = (
  names: ReadonlySet<string>,
  preference: readonly string[]
): string[] => preference.filter((name) => names.has(name));

const describeChoice = (
  dir: string,
  kind: "base" | "override",
  found: readonly string[]
): string => {
  const paths = found.map((name) => posix.join(dir, name));
  const partner = kind === "base" ? "override" : "base";

  return `Found several Compose ${kind} files with supported names (${paths.join(", ")}). Compose uses ${paths[0]}. Docker Doctor pairs ${paths[0]} with the ${partner} file and still judges ${paths.slice(1).join(", ")} alone.`;
};

/**
 * Pairs each directory's base Compose file with the override Compose loads
 * after it when no `-f` is given (compose-go `WithDefaultConfigPath`,
 * `cli/options.go:222-242`): the first base name present, then the first
 * override name present in the same directory. An override with no base
 * beside it is never loaded by default, so it is not paired.
 */
export const pairComposeFiles = (
  files: readonly string[],
  onWarning?: (message: string) => void
): ComposeOverlay[] => {
  const namesByDir = new Map<string, Set<string>>();

  for (const file of files) {
    const dir = posix.dirname(file);
    const names = namesByDir.get(dir) ?? new Set<string>();
    names.add(posix.basename(file));
    namesByDir.set(dir, names);
  }

  const overlays: ComposeOverlay[] = [];

  for (const [dir, names] of namesByDir) {
    const bases = pickByPreference(names, BASE_FILE_NAMES);
    const overrides = pickByPreference(names, OVERRIDE_FILE_NAMES);
    const [base] = bases;
    const [override] = overrides;

    if (base === undefined || override === undefined) {
      continue;
    }

    if (bases.length > 1) {
      onWarning?.(describeChoice(dir, "base", bases));
    }

    if (overrides.length > 1) {
      onWarning?.(describeChoice(dir, "override", overrides));
    }

    overlays.push({
      base: posix.join(dir, base),
      override: posix.join(dir, override),
    });
  }

  return overlays;
};

/** A file Compose runs only after a base, as `-f base -f overlay`. */
interface ComposeNamedOverlay {
  base: string;
  overlay: string;
}

const NAMED_OVERLAY = /^(?:docker-)?compose\..+\.ya?ml$/u;

/**
 * Pairs each `compose.<env>.yaml` or `docker-compose.<env>.yml` file with the
 * base Compose prefers in its directory. Compose never loads such a file by
 * default: it is run as `docker compose -f compose.yaml -f compose.<env>.yaml`
 * (https://docs.docker.com/compose/how-tos/multiple-compose-files/merge/).
 * Whether it extends the base or stands alone is for the caller to judge.
 */
export const pairNamedOverlays = (
  files: readonly string[]
): ComposeNamedOverlay[] => {
  const names = new Set(files);

  return files.flatMap((file) => {
    const dir = posix.dirname(file);
    const name = posix.basename(file);

    const base = BASE_FILE_NAMES.find((candidate) =>
      names.has(posix.join(dir, candidate))
    );

    if (
      base === undefined ||
      !NAMED_OVERLAY.test(name) ||
      BASE_FILE_NAMES.includes(name) ||
      OVERRIDE_FILE_NAMES.includes(name)
    ) {
      return [];
    }

    return [{ base: posix.join(dir, base), overlay: file }];
  });
};

// What makes two entries of a merged list the same entry
// (`override/uncity.go:31-176`).
type EntryKey = (entry: ComposeValue) => string;

const textOf: EntryKey = (entry) => JSON.stringify(entry);

// A string is keyed by itself.
const scalarKey: EntryKey = (entry) =>
  isComposeString(entry) ? entry : textOf(entry);

const stringField = (entry: ComposeValue, key: string): string | undefined => {
  const value = isComposeMapping(entry) ? entry[key] : undefined;

  return isComposeString(value) ? value : undefined;
};

// `KEY=VALUE` is keyed by `KEY`.
const keyValueKey: EntryKey = (entry) =>
  isComposeString(entry) ? (entry.split("=", 1)[0] ?? entry) : textOf(entry);

// A volume is keyed by its target. A lone short-syntax path is an anonymous
// volume at that target.
const volumeKey: EntryKey = (entry) => {
  if (isComposeString(entry)) {
    const [source, target] = splitVolumeSpec(entry);

    return target ?? source ?? entry;
  }

  return stringField(entry, "target") ?? textOf(entry);
};

// The same once each default is known to be the value. Compose fills in the
// variables of a file before it merges it, and cleans the target of a string.
const filledVolumeKey: EntryKey = (entry) => {
  if (!isComposeString(entry)) {
    return resolveHostVariables(volumeKey(entry));
  }

  const [source, target] = splitVolumeSpec(fillSplitDefaults(entry));

  return joinPaths(resolveHostVariables(target ?? source ?? entry), ".");
};

const portKey: EntryKey = (entry) => {
  if (!isComposeMapping(entry)) {
    return scalarKey(entry);
  }

  const { host_ip: host, protocol, published, target } = entry;

  return textOf([
    host ?? "0.0.0.0",
    published ?? null,
    target ?? null,
    protocol ?? "tcp",
  ]);
};

const mountKey =
  (directory: string): EntryKey =>
  (entry) =>
    isComposeString(entry)
      ? `${directory}/${entry}`
      : (stringField(entry, "target") ??
        `${directory}/${stringField(entry, "source") ?? ""}`);

const deviceKey: EntryKey = (entry) => {
  if (!isComposeString(entry)) {
    return stringField(entry, "target") ?? textOf(entry);
  }

  const [host, container] = entry.split(":");
  const written = container ?? host ?? entry;
  const [source, target = source] = splitVolumeSpec(entry);

  // The first colon can stand in a default. Two such entries are one only when
  // both ways to read them agree, so no device goes missing.
  return target === written ? written : textOf([written, target ?? entry]);
};

const pathKey: EntryKey = (entry) =>
  stringField(entry, "path") ?? scalarKey(entry);

// What a fold knows of the list it returned: how many of its entries have
// each text, and where the entry for each key is.
interface FoldIndex {
  entryKey?: EntryKey;
  positions: Map<string, number>;
  read: unknown;
  texts: Map<string, number>;
}

const foldIndexes = new WeakMap<readonly unknown[], FoldIndex>();

const identity = (entry: ComposeValue): ComposeValue => entry;

/**
 * The mappings and lists that a chain of merges made itself. Nothing else holds
 * them, so the next merge of the chain changes them in place. A copy for each
 * of many documents would take time quadratic in their number.
 */
interface OwnedValues {
  /** Whether a default in an entry is its value, as in `mergeEntries`. */
  isFilled: boolean;
  lists: WeakMap<readonly ComposeValue[], ComposeValue[]>;
  mappings: WeakSet<ComposeMapping>;
}

export const newOwnedValues = (isFilled: boolean): OwnedValues => ({
  isFilled,
  lists: new WeakMap(),
  mappings: new WeakSet(),
});

const ownMapping = (
  mapping: ComposeMapping,
  { mappings }: OwnedValues
): ComposeMapping => {
  if (mappings.has(mapping)) {
    return mapping;
  }

  const copy = { ...mapping };

  mappings.add(copy);

  return copy;
};

// An assignment would call the setter of a key named `__proto__`.
const setEntry = (
  mapping: ComposeMapping,
  key: string,
  value: ComposeValue | undefined
): void => {
  Object.defineProperty(mapping, key, {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
};

// Lists merged in order (`override/merge.go:202-210`): each list after the
// first appends the entries that are not already there. Where Compose keeps
// one entry per key (`override/uncity.go:93-109`), an entry whose key is
// already there replaces that entry in place, and the first list's own
// entries collapse the same way once a second list merges over it. An entry
// a list replaces still counts as there until that list has merged, as
// Compose compares a list's entries with the merged list before it collapses
// keys. One pass over every entry, so many documents merge in linear time.
// `owned` is the first list, when the fold may change it.
const foldEntries = <Entry>(
  lists: readonly (readonly Entry[])[],
  read: (entry: Entry) => ComposeValue,
  entryKey?: EntryKey,
  owned?: Entry[]
): Entry[] => {
  const [first = [], ...rest] = lists;

  if (rest.length === 0) {
    return [...first];
  }

  // A list an earlier fold returned is merged over without reading it again.
  const cached = foldIndexes.get(first);

  const known =
    cached?.read === read && cached.entryKey === entryKey ? cached : undefined;

  const reused = known === undefined ? undefined : owned;
  const merged: Entry[] = reused ?? (known === undefined ? [] : [...first]);

  const { positions, texts } =
    known !== undefined && reused !== undefined
      ? known
      : {
          positions: new Map<string, number>(known?.positions),
          texts: new Map<string, number>(known?.texts),
        };

  let replaced: string[] = [];

  const add = (entry: Entry, compared: boolean) => {
    const value = read(entry);
    const text = textOf(value);

    if (compared && texts.has(text)) {
      return;
    }

    texts.set(text, (texts.get(text) ?? 0) + 1);

    const key = entryKey?.(value);
    const position = key === undefined ? undefined : positions.get(key);
    const previous = position === undefined ? undefined : merged[position];

    if (position === undefined || previous === undefined) {
      if (key !== undefined) {
        positions.set(key, merged.length);
      }

      merged.push(entry);

      return;
    }

    replaced.push(textOf(read(previous)));
    merged[position] = entry;
  };

  if (known === undefined) {
    for (const entry of first) {
      add(entry, false);
    }
  }

  for (const list of rest) {
    for (const entry of list) {
      add(entry, true);
    }

    for (const text of replaced) {
      const count = (texts.get(text) ?? 1) - 1;

      if (count === 0) {
        texts.delete(text);
      } else {
        texts.set(text, count);
      }
    }

    replaced = [];
  }

  foldIndexes.set(merged, { entryKey, positions, read, texts });

  return merged;
};

/**
 * How Compose merges two values at a path when not as plain mappings and
 * lists (`override/merge.go:42-76`):
 *
 * - `keyValue`: `KEY=VALUE` lists and mappings, merged by key. Compose reads
 *   the result as a mapping (`transform/canonical.go`), the form kept here.
 * - `mapping`: lists of names and mappings, merged as mappings, each name
 *   taking `entryDefault`. Two lists of names stay one list of names.
 * - `sequence`: a string, a list or a mapping, merged as lists.
 * - `replace`: the override replaces the base.
 * - `build`: a string is the build context.
 * - `logging`: the override replaces the base when it names another driver.
 */
type MergeKind =
  | "keyValue"
  | "mapping"
  | "sequence"
  | "replace"
  | "build"
  | "logging";

/**
 * The merge Compose applies at a path, and the key that makes two entries of
 * the merged list one entry (`override/uncity.go:31-68`).
 */
export interface MergeRule {
  merge?: MergeKind;
  entryDefault?: ComposeValue;
  entryKey?: EntryKey;
  /** The key where a default in an entry is its value. */
  filledKey?: EntryKey;
}

const KEY_VALUE: MergeRule = { merge: "keyValue" };
const REPLACE: MergeRule = { merge: "replace" };

const sequenceOf = (entryKey?: EntryKey): MergeRule => ({
  entryKey,
  merge: "sequence",
});

const CONTAINER_RULES: [string, MergeRule][] = [
  ["annotations", KEY_VALUE],
  ["build", { merge: "build" }],
  ["build.additional_contexts", KEY_VALUE],
  ["build.args", KEY_VALUE],
  ["build.extra_hosts", sequenceOf()],
  ["build.labels", KEY_VALUE],
  ["build.tags", { entryKey: keyValueKey }],
  ["cap_add", { entryKey: keyValueKey }],
  ["cap_drop", { entryKey: keyValueKey }],
  ["command", REPLACE],
  ["configs", { entryKey: mountKey("") }],
  [
    "depends_on",
    {
      entryDefault: { condition: "service_started", required: true },
      merge: "mapping",
    },
  ],
  ["devices", { entryKey: deviceKey }],
  ["dns", sequenceOf(keyValueKey)],
  ["dns_opt", sequenceOf(keyValueKey)],
  ["dns_search", sequenceOf(keyValueKey)],
  ["entrypoint", REPLACE],
  ["env_file", sequenceOf(pathKey)],
  ["environment", KEY_VALUE],
  ["expose", { entryKey: scalarKey }],
  ["extra_hosts", sequenceOf()],
  ["healthcheck.test", REPLACE],
  ["label_file", sequenceOf()],
  ["labels", KEY_VALUE],
  ["logging", { merge: "logging" }],
  ["models", { merge: "mapping" }],
  ["networks", { merge: "mapping" }],
  ["networks.*.aliases", { entryKey: keyValueKey }],
  ["networks.*.link_local_ips", { entryKey: keyValueKey }],
  ["ports", { entryKey: portKey }],
  ["profiles", { entryKey: keyValueKey }],
  ["secrets", { entryKey: mountKey("/run/secrets") }],
  ["sysctls", KEY_VALUE],
  ["tmpfs", sequenceOf(keyValueKey)],
  ["volumes", { entryKey: volumeKey, filledKey: filledVolumeKey }],
];

const MERGE_RULES: [string[], MergeRule][] = [
  ...["services", "jobs"].flatMap((root) =>
    CONTAINER_RULES.map(([attribute, rule]): [string[], MergeRule] => [
      [root, "*", ...attribute.split(".")],
      rule,
    ])
  ),
  [["services", "*", "deploy", "labels"], KEY_VALUE],
  [["services", "*", "links"], { entryKey: keyValueKey }],
  ...["networks", "volumes", "secrets", "configs"].map(
    (root): [string[], MergeRule] => [[root, "*", "labels"], KEY_VALUE]
  ),
];

/** The rule Compose merges the values at `path` by, if not the plain one. */
export const mergeRuleAt = (
  path: readonly (string | number)[]
): MergeRule | undefined =>
  MERGE_RULES.find(
    ([pattern]) =>
      pattern.length === path.length &&
      pattern.every(
        (part, index) => part === "*" || part === String(path[index])
      )
  )?.[1];

const entryKeyOf = (
  rule: MergeRule | undefined,
  isFilled: boolean
): EntryKey | undefined =>
  (isFilled ? rule?.filledKey : undefined) ?? rule?.entryKey;

/**
 * The entries of lists merged in order at `path`, as Compose merges them.
 * `read` gives the value of an entry that carries more than its value. The
 * lists are filled once the `.env` file is read. The documents of one file merge
 * before that, and then a default says nothing about the value.
 */
export const mergeEntries = <Entry>(
  lists: readonly (readonly Entry[])[],
  read: (entry: Entry) => ComposeValue,
  path: readonly (string | number)[],
  isFilled: boolean
): Entry[] => {
  const rule = mergeRuleAt(path);

  if (rule?.merge === "replace") {
    return [...(lists.at(-1) ?? [])];
  }

  return foldEntries(lists, read, entryKeyOf(rule, isFilled));
};

// `override/merge.go:320-342`: the short list form becomes a mapping, each
// entry taking the attribute's defaults.
const toMapping = (
  value: ComposeValue,
  entryDefault: ComposeValue
): ComposeMapping => {
  if (isComposeMapping(value)) {
    return value;
  }

  const entries = isComposeSequence(value) ? value : [value];

  return Object.fromEntries(
    entries.flatMap((name) =>
      isComposeString(name) ? [[name, entryDefault]] : []
    )
  );
};

const formatValue = (value: ComposeValue): string =>
  isComposeMapping(value) || isComposeSequence(value)
    ? textOf(value)
    : String(value);

// `override/merge.go:223-252`: a mapping becomes sorted `KEY=VALUE` entries.
const toSequence = (value: ComposeValue): readonly ComposeValue[] => {
  if (isComposeSequence(value)) {
    return value;
  }

  if (!isComposeMapping(value)) {
    return value === null ? [] : [value];
  }

  return Object.entries(value)
    .flatMap(([key, entry]) => {
      if (entry === null || entry === undefined) {
        return [key];
      }

      return (isComposeSequence(entry) ? entry : [entry]).map(
        (item) => `${key}=${formatValue(item)}`
      );
    })
    .toSorted();
};

// The `KEY`, value pairs of a `KEY=VALUE` list or a mapping. A bare `KEY`
// has a null value.
export const keyValues = (
  value: ComposeValue
): [string, ComposeValue | undefined][] => {
  if (isComposeMapping(value)) {
    return Object.entries(value);
  }

  return toSequence(value).flatMap((entry): [string, ComposeValue][] => {
    if (!isComposeString(entry)) {
      return [];
    }

    const separator = entry.indexOf("=");

    return separator === -1
      ? [[entry, null]]
      : [[entry.slice(0, separator), entry.slice(separator + 1)]];
  });
};

const toBuild = (value: ComposeValue): ComposeValue =>
  isComposeString(value) ? { context: value } : value;

type Forms =
  | { merged: ComposeValue }
  | { entries: [string, ComposeValue | undefined][]; base: ComposeMapping }
  | { base: ComposeValue; override: ComposeValue };

// For each merge, the two values in the form Compose merges them in, the
// entries to set in the base, or the merged value when the merge settles it.
const FORMS: Record<
  MergeKind,
  (base: ComposeValue, override: ComposeValue, rule: MergeRule) => Forms
> = {
  build: (base, override) => ({
    base: toBuild(base),
    override: toBuild(override),
  }),
  // The last value for a key wins, at the place of the first.
  keyValue: (base, override) => ({
    base: isComposeMapping(base) ? base : Object.fromEntries(keyValues(base)),
    entries: keyValues(override),
  }),
  logging: (base, override) => {
    const driver = composeField(override, "driver");
    const baseDriver = composeField(base, "driver");

    return driver === undefined ||
      baseDriver === undefined ||
      driver === baseDriver
      ? { base, override }
      : { merged: override };
  },
  mapping: (base, override, { entryDefault = null }) =>
    isComposeSequence(base) && isComposeSequence(override)
      ? { base, override }
      : {
          base: toMapping(base, entryDefault),
          override: toMapping(override, entryDefault),
        },
  replace: (_, override) => ({ merged: override }),
  sequence: (base, override) => ({
    base: toSequence(base),
    override: toSequence(override),
  }),
};

const foldLists = (
  base: readonly ComposeValue[],
  override: readonly ComposeValue[],
  entryKey: EntryKey | undefined,
  { lists }: OwnedValues
): ComposeValue[] => {
  const merged = foldEntries(
    [base, override],
    identity,
    entryKey,
    lists.get(base)
  );

  lists.set(merged, merged);

  return merged;
};

const setEntries = (
  base: ComposeMapping,
  entries: readonly [string, ComposeValue | undefined][],
  owned: OwnedValues
): ComposeMapping => {
  const merged = ownMapping(base, owned);

  for (const [key, value] of entries) {
    setEntry(merged, key, value);
  }

  return merged;
};

const mergeMappings = (
  base: ComposeMapping,
  override: ComposeMapping,
  mergeEntry: (
    base: ComposeValue,
    override: ComposeValue,
    key: string
  ) => ComposeValue
): [string, ComposeValue][] =>
  Object.entries(override).flatMap(([key, value]) => {
    if (value === undefined) {
      return [];
    }

    const existing = Object.hasOwn(base, key) ? base[key] : undefined;

    return [
      [key, existing === undefined ? value : mergeEntry(existing, value, key)],
    ];
  });

// `override/merge.go:79-125`
const mergeValue = (
  base: ComposeValue,
  override: ComposeValue,
  path: ComposePath,
  owned: OwnedValues
): ComposeValue => {
  // A null override keeps the base value. Only `!reset` removes it.
  if (override === null) {
    return base;
  }

  if (base === null) {
    return override;
  }

  const rule = mergeRuleAt(path);

  const forms =
    rule?.merge === undefined
      ? { base, override }
      : FORMS[rule.merge](base, override, rule);

  if ("merged" in forms) {
    return forms.merged;
  }

  if ("entries" in forms) {
    return setEntries(forms.base, forms.entries, owned);
  }

  const { base: left, override: right } = forms;

  if (isComposeMapping(left) && isComposeMapping(right)) {
    const entries = mergeMappings(left, right, (from, over, key) =>
      mergeValue(from, over, [...path, key], owned)
    );

    return setEntries(left, entries, owned);
  }

  return isComposeSequence(left) && isComposeSequence(right)
    ? foldLists(left, right, entryKeyOf(rule, owned.isFilled), owned)
    : right;
};

/**
 * A service merged over the service it extends. Compose merges the two by
 * the rules it merges an override with (compose-go `override/extends.go`).
 */
export const extendService = (
  parent: ComposeMapping,
  child: ComposeMapping,
  name: string
): ComposeMapping => {
  const merged = mergeValue(
    parent,
    child,
    ["services", name],
    newOwnedValues(true)
  );

  return isComposeMapping(merged) ? merged : child;
};

// `loader/reset.go:285-324`: the value at a tagged path is deleted from the
// files loaded so far, before the tagged file merges over them.
const withoutPath = (
  value: ComposeValue,
  path: ComposePath,
  owned: OwnedValues
): ComposeValue => {
  const [key, ...rest] = path;

  if (
    key === undefined ||
    !isComposeMapping(value) ||
    !Object.hasOwn(value, key)
  ) {
    return value;
  }

  const kept = ownMapping(value, owned);

  if (rest.length === 0) {
    Reflect.deleteProperty(kept, key);
  } else {
    setEntry(kept, key, withoutPath(value[key] ?? null, rest, owned));
  }

  return kept;
};

/**
 * The project Compose runs from a base file and its override: the override's
 * `!reset` and `!override` paths are deleted from the base, then the
 * override merges over it (compose-go `loader/loader.go:623` and `:637`).
 * Merges that each go over the result of the last one share `owned`.
 */
export const overlayCompose = (
  base: Pick<ComposeFile, "document">,
  override: Pick<ComposeFile, "document" | "replacedPaths">,
  owned = newOwnedValues(true)
): ComposeValue => {
  let cleared = base.document;

  for (const path of override.replacedPaths) {
    cleared = withoutPath(cleared, path, owned);
  }

  return mergeValue(cleared, override.document, [], owned);
};
