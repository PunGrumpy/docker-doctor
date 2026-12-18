import {
  mergeEntries,
  mergeRuleAt,
  overlayCompose,
  pairComposeFiles,
  pairNamedOverlays,
} from "../parsers/compose-overlay";
import type { ComposeFile, ComposePath } from "../parsers/compose-parser";
import {
  composeField,
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import {
  pinServiceImage,
  requireResourceLimits,
  requireRestartPolicy,
  useDependsOnCondition,
} from "../rules/compose";
import { hasIncludes, undefinedModelReference } from "../rules/compose-models";
import { noExposedUnauthenticatedService } from "../rules/compose-ports";
import {
  noBroadBindMount,
  noDockerSocketMount,
  noHostNamespaces,
  noPlaintextSecrets,
  noPrivilegedService,
  noWeakenedConfinement,
  noWeakenedMcpGateway,
} from "../rules/compose-security";
import {
  composeServices,
  extendsChains,
  isProviderService,
  resolveExtends,
} from "../rules/compose-services";
import { allComposeRules } from "../rules/index";
import type {
  ComposeLocator,
  ComposeMapping,
  ComposeRule,
  ComposeValue,
  Diagnostic,
  RuleSeverity,
} from "../types/index";
import { isAnalyzableCompose } from "./analyzable";
import type { DotEnvView } from "./compose-dotenv";
import { withDotEnv } from "./compose-dotenv";
import { resolveSeverity } from "./resolve-severity";

interface RuleSettings {
  rulesConfig?: Record<string, RuleSeverity>;
  categoriesConfig?: Record<string, RuleSeverity>;
}

// What one rule reads for one file: the services to judge, the locator for
// their lines, and the project they belong to when that is more than the
// file.
interface RuleInput {
  content: ComposeValue;
  locate?: ComposeLocator;
  project?: ComposeValue;
}

type InputFor = (rule: ComposeRule) => readonly RuleInput[];

// A line no file has. A rule that judges the merged project finds every
// risky value in it, and a file's locator answers this for a value the other
// file of the pair set, so the finding is reported once, by that other file.
const ELSEWHERE = -1;

const applyRules = (
  file: string,
  inputFor: InputFor,
  { rulesConfig, categoriesConfig }: RuleSettings,
  mask: DotEnvView["mask"]
): Diagnostic[] => {
  const diagnostics: Diagnostic[] = [];

  for (const rule of allComposeRules) {
    const severity = resolveSeverity(rule, rulesConfig, categoriesConfig);

    if (severity === "off") {
      continue;
    }

    const ruleDiagnostics = inputFor(rule).flatMap(
      ({ content, locate, project }) =>
        rule
          .check(content, file, { locate, project })
          .flatMap((diag) =>
            diag.line === ELSEWHERE ? [] : [mask(diag, rule.help)]
          )
    );

    for (const diag of ruleDiagnostics) {
      diag.category = rule.category;

      if (severity !== rule.defaultSeverity) {
        diag.severity = severity;
      }
    }

    diagnostics.push(...ruleDiagnostics);
  }

  return diagnostics;
};

const valueAt = (
  value: ComposeValue | undefined,
  path: ComposePath
): ComposeValue | undefined => {
  let node = value;

  for (const key of path) {
    node = composeField(node, key);
  }

  return node;
};

// The value at `path`. The merged project holds a `KEY=VALUE` list as a
// mapping, so a file that writes the list holds the value of `KEY` in the
// entry that names it.
const settingAt = (
  document: ComposeValue,
  path: ComposePath
): ComposeValue | undefined => {
  const parent = path.slice(0, -1);
  const list = valueAt(document, parent);

  if (mergeRuleAt(parent)?.merge !== "keyValue" || !isComposeSequence(list)) {
    return valueAt(document, path);
  }

  return list.find(
    (entry) => isComposeString(entry) && entry.split("=", 1)[0] === path.at(-1)
  );
};

type LocatorPath = Parameters<ComposeLocator>[0];

interface ListSource {
  list: number;
  position: number;
}

interface ListEntry extends ListSource {
  value: ComposeValue;
}

// The list that holds the entry at `position` of the lists merged in order
// at `path`, and the entry's position there.
const listSource = (
  lists: readonly (ComposeValue | undefined)[],
  path: LocatorPath,
  position: number
): ListSource | undefined =>
  mergeEntries(
    lists.flatMap((entries, list): ListEntry[][] =>
      isComposeSequence(entries)
        ? [entries.map((value, index) => ({ list, position: index, value }))]
        : []
    ),
    (entry) => entry.value,
    path
  )[position];

// A setting a service inherits through `extends` is written on a service it
// extends. This maps the setting's path on the merged service to its path on
// the service of `document` that writes it. The chains are looked up once
// per document, not per finding, or thousands of services would take time
// quadratic in their number.
const writtenPaths = (
  document: ComposeValue
): ((path: LocatorPath) => LocatorPath) => {
  const chainOf = extendsChains(document);

  return (path) => {
    const [root, name, ...setting] = path;

    if (root !== "services" || name === undefined || setting.length === 0) {
      return path;
    }

    const chain = chainOf(String(name));
    const listEnd = setting.findIndex(Number.isInteger);

    const keys = (listEnd === -1 ? setting : setting.slice(0, listEnd)).map(
      String
    );

    const written = chain.map((service) =>
      settingAt(document, ["services", service, ...keys])
    );

    if (listEnd === -1) {
      const writer = written.findIndex(
        (value) => value !== undefined && value !== null
      );

      return ["services", chain[writer] ?? name, ...setting];
    }

    const source = listSource(
      written.toReversed(),
      ["services", name, ...keys],
      Number(setting[listEnd])
    );

    return source === undefined
      ? path
      : [
          "services",
          chain.toReversed()[source.list] ?? name,
          ...keys,
          source.position,
          ...setting.slice(listEnd + 1),
        ];
  };
};

const locateWriters = (
  locate: ComposeLocator | undefined,
  document: ComposeValue
): ComposeLocator | undefined => {
  if (locate === undefined) {
    return undefined;
  }

  const writtenPath = writtenPaths(document);

  return (path) => locate(writtenPath(path));
};

// A value the `.env` file sets is not written in the Compose file, so the
// secrets rule reads the file as written. A `${VAR}` there is the layout it
// recommends.
const AS_WRITTEN_RULES: ReadonlySet<ComposeRule> = new Set([
  noPlaintextSecrets,
]);

export const runComposeRules = (
  composeContent: ComposeValue,
  file: string,
  rulesConfig?: Record<string, RuleSeverity>,
  categoriesConfig?: Record<string, RuleSeverity>,
  locate?: ComposeLocator,
  dotenv?: ReadonlyMap<string, string>
): Diagnostic[] => {
  // Only analyzable files count toward the score, so only they may
  // produce findings.
  if (!isAnalyzableCompose(composeContent)) {
    return [];
  }

  const dotEnv = withDotEnv(dotenv);
  const content = dotEnv.interpolate(composeContent);
  const input = { content, locate: locateWriters(locate, content) };

  const written = {
    content: composeContent,
    locate: locateWriters(locate, composeContent),
  };

  return applyRules(
    file,
    (rule) => [AS_WRITTEN_RULES.has(rule) ? written : input],
    { categoriesConfig, rulesConfig },
    dotEnv.mask
  );
};

// The rules that report a setting a service lacks, each with the settings
// it looks for in a service. Compose runs a base file merged with its
// override, so these judge the merged service.
const EFFECTIVE_SERVICE_RULES: ReadonlyMap<
  ComposeRule,
  readonly ComposePath[]
> = new Map([
  [
    requireResourceLimits,
    [
      ["deploy", "resources", "limits", "cpus"],
      ["deploy", "resources", "limits", "memory"],
      ["mem_limit"],
      ["cpus"],
      ["cpu_quota"],
    ],
  ],
  [requireRestartPolicy, [["restart"], ["deploy", "restart_policy"]]],
]);

// The rules that look a name up in the merged project. They judge each
// file's own lines, but a model, a service or an image build in one file can
// serve a name the other writes.
const PROJECT_LOOKUP_RULES: ReadonlySet<ComposeRule> = new Set([
  pinServiceImage,
  undefinedModelReference,
  useDependsOnCondition,
]);

// The rules that report a risky value a service sets. A risk can need
// values from both files, such as the base's image and the override's port,
// and the override can take a risky value away. So these judge the merged
// service, and the file that last set the value reports it.
const MERGED_SERVICE_RULES: ReadonlySet<ComposeRule> = new Set([
  noBroadBindMount,
  noDockerSocketMount,
  noExposedUnauthenticatedService,
  noHostNamespaces,
  noPrivilegedService,
  noWeakenedConfinement,
  noWeakenedMcpGateway,
]);

/** One parsed Compose file of a scan. */
export interface ComposeSource {
  file: string;
  compose: ComposeFile;
  locate?: ComposeLocator;
  /**
   * The variables of the `.env` file in the file's directory, which
   * Compose interpolates the file with.
   */
  dotenv?: ReadonlyMap<string, string>;
}

const ownInput = ({ compose, locate }: ComposeSource): RuleInput => ({
  content: compose.document,
  locate: locateWriters(locate, compose.document),
});

// The rules that judge the project, as Compose merges it.
const PROJECT_RULES: ReadonlySet<ComposeRule> = new Set([
  ...EFFECTIVE_SERVICE_RULES.keys(),
  ...PROJECT_LOOKUP_RULES,
  ...MERGED_SERVICE_RULES,
]);

// Every other rule judges what a file writes. In a file of several YAML
// documents it reads each document alone, as it reads each file of a pair,
// so a value a later document replaces is still reported where it is
// written.
const documentInputs = (source: ComposeSource): RuleInput[] => {
  const { compose, locate } = source;

  return compose.documents.length < 2
    ? [ownInput(source)]
    : compose.documents.map((content, index) => ({
        content,
        locate: locateWriters(
          locate && ((path) => locate(path, index)),
          content
        ),
      }));
};

// The service of the same file another service extends, as written.
const parentName = (config: ComposeMapping): ComposeValue | undefined => {
  const { extends: parent } = config;

  if (composeField(parent, "file") !== undefined) {
    return undefined;
  }

  return isComposeString(parent) ? parent : composeField(parent, "service");
};

const runsAlone = (config: ComposeMapping): boolean =>
  config.image !== undefined ||
  config.build !== undefined ||
  config.extends !== undefined ||
  isProviderService(config);

// The services a file writes in full: one that Compose can run without
// another file, or one that another service of the file extends. One that
// takes a setting away with `!reset` or `!override` is judged too, as the
// setting is then gone from the included service.
const completeServices = ({
  document,
  replacedPaths,
}: ComposeFile): Set<string> => {
  const services = composeField(document, "services");

  const complete = new Set<string>(
    replacedPaths.flatMap(([root, name]) =>
      root === "services" && name !== undefined ? [name] : []
    )
  );

  if (!isComposeMapping(services)) {
    return complete;
  }

  for (const [name, config] of Object.entries(services)) {
    if (!isComposeMapping(config)) {
      continue;
    }

    if (runsAlone(config)) {
      complete.add(name);
    }

    const parent = parentName(config);

    if (isComposeString(parent)) {
      complete.add(parent);
    }
  }

  return complete;
};

/**
 * Whether a service only adds to one that a file the project includes
 * defines. The scan does not read included files. It is decided from the
 * files as written, as resolving `extends` drops the ones that name
 * another file.
 */
const includedAdditions = (
  project: ComposeValue,
  files: readonly ComposeFile[]
): ((name: string) => boolean) => {
  if (!hasIncludes(project)) {
    return () => false;
  }

  const complete = files.map(completeServices);

  return (name) => !complete.some((names) => names.has(name));
};

// The missing-setting rules leave out a service that only adds to an
// included one, as its settings may be in the included file.
const judgedInput = (source: ComposeSource): RuleInput => {
  const input = ownInput(source);
  const { document } = source.compose;
  const added = includedAdditions(document, [source.compose]);

  if (!(isComposeMapping(document) && isComposeMapping(document.services))) {
    return input;
  }

  const services = Object.entries(document.services).filter(
    ([name]) => !added(name)
  );

  return {
    ...input,
    content: { ...document, services: Object.fromEntries(services) },
    project: document,
  };
};

const ownInputs = (source: ComposeSource): InputFor => {
  const judged = judgedInput(source);

  return (rule) => {
    if (EFFECTIVE_SERVICE_RULES.has(rule)) {
      return [judged];
    }

    return PROJECT_RULES.has(rule)
      ? [ownInput(source)]
      : documentInputs(source);
  };
};

const servicesNamed = (
  project: ComposeValue,
  keep: (name: string) => boolean
): ComposeValue => ({
  services: Object.fromEntries(
    composeServices(project).filter(([name]) => keep(name))
  ),
});

const isPrefix = (prefix: ComposePath, path: ComposePath): boolean =>
  prefix.length <= path.length &&
  prefix.every((key, index) => path[index] === key);

// For each base service that set one of `settings`, the first `!reset` or
// `!override` path of the override that takes it away. Compose deletes the
// base value at that path before the merge (compose-go
// `loader/reset.go:285-324`), so setting it again in the base cannot help.
const removedByOverride = (
  settings: readonly ComposePath[],
  base: ComposeValue,
  replacedPaths: readonly ComposePath[]
): Map<string, ComposePath> => {
  const onServices: ComposePath[] = [];
  const byService = new Map<string, ComposePath[]>();

  for (const path of replacedPaths) {
    const [root, name] = path;

    if (root !== "services") {
      continue;
    }

    // A tag on `services` itself reaches every service.
    if (name === undefined) {
      onServices.push(path);
    } else {
      const tags = byService.get(name) ?? [];
      tags.push(path);
      byService.set(name, tags);
    }
  }

  const removed = new Map<string, ComposePath>();

  for (const [name, config] of composeServices(base)) {
    const held = settings.flatMap((setting) =>
      valueAt(config, setting) === undefined
        ? []
        : [["services", name, ...setting]]
    );

    const removal = [...onServices, ...(byService.get(name) ?? [])].find(
      (path) => held.some((setting) => isPrefix(path, setting))
    );

    if (removal !== undefined) {
      removed.set(name, removal);
    }
  }

  return removed;
};

// A path reached through a merge key has no node of its own, so the nearest
// enclosing node the file writes stands in.
const locateNearest = (
  locate: ComposeLocator,
  path: LocatorPath
): number | undefined =>
  path
    .map((_, index) => locate(path.slice(0, path.length - index)))
    .find((line) => line !== undefined);

// The override's locator, with each service whose setting it removed placed
// at the tag that removed it.
const locateRemovals = (
  locate: ComposeLocator | undefined,
  removed: ReadonlyMap<string, ComposePath>
): ComposeLocator | undefined => {
  if (locate === undefined) {
    return undefined;
  }

  return (path) => {
    const [root, name] = path;

    const removal =
      path.length === 2 && root === "services"
        ? removed.get(String(name))
        : undefined;

    if (removal === undefined) {
      return locate(path);
    }

    return locateNearest(locate, removal);
  };
};

type Side = "base" | "override";

interface ValueSource {
  path: LocatorPath;
  side: Side;
}

// The file that last set the merged project's value at `path`, and the
// path of that value in the file. A list keeps the base's entries first,
// unless a `!reset` or `!override` cleared them, and appends the override's
// entries it does not already hold. Any other value comes from the override
// when the override sets it, as a null there keeps the base value.
const sourceOf = (
  path: LocatorPath,
  base: ComposeFile,
  override: ComposeFile
): ValueSource => {
  const listEnd = path.findIndex((segment) => Number.isInteger(segment));

  if (listEnd === -1) {
    const value = settingAt(override.document, path.map(String));

    return {
      path,
      side: value === undefined || value === null ? "base" : "override",
    };
  }

  const listPath = path.slice(0, listEnd).map(String);

  const cleared = override.replacedPaths.some((tagged) =>
    isPrefix(tagged, listPath)
  );

  const source = listSource(
    [
      cleared ? undefined : valueAt(base.document, listPath),
      valueAt(override.document, listPath),
    ],
    listPath,
    Number(path[listEnd])
  );

  return source === undefined
    ? { path, side: "override" }
    : {
        path: [...listPath, source.position, ...path.slice(listEnd + 1)],
        side: source.list === 0 ? "base" : "override",
      };
};

// One file's locator for a rule that judges the merged project: the line
// of each value this file set, and ELSEWHERE for the rest.
const locateOwnValues =
  (
    side: Side,
    locate: ComposeLocator | undefined,
    owner: (path: LocatorPath) => ValueSource
  ): ComposeLocator =>
  (path) => {
    const source = owner(path);

    if (source.side !== side) {
      return ELSEWHERE;
    }

    return locate === undefined
      ? undefined
      : locateNearest(locate, source.path);
  };

const inputsFor =
  (
    source: ComposeSource,
    project: ComposeValue,
    merged: ReadonlyMap<ComposeRule, RuleInput>
  ): InputFor =>
  (rule) => {
    const input = merged.get(rule);

    if (input !== undefined) {
      return [input];
    }

    return PROJECT_LOOKUP_RULES.has(rule)
      ? [{ ...ownInput(source), project }]
      : documentInputs(source);
  };

const withExtendsResolved = (compose: ComposeFile): ComposeFile => ({
  ...compose,
  document: resolveExtends(compose.document),
});

// What each rule reads for the base and the override of one pair. The base
// answers for a missing setting of a service it defines, at the service's
// line, because that is where a user adds one. When the override took the
// setting away with `!reset` or `!override`, the override answers for it, at
// that tag, because only the override can give it back. The override also
// answers for the services only it defines. A risky value is reported by
// the file that last set it.
const pairInputs = (
  base: ComposeSource,
  override: ComposeSource
): [InputFor, InputFor] => {
  // Compose resolves `extends` in each file before it merges the two, so a
  // service does not inherit what the override sets on its parent.
  const resolvedBase = withExtendsResolved(base.compose);
  const resolvedOverride = withExtendsResolved(override.compose);
  const project = overlayCompose(resolvedBase, resolvedOverride);

  const inBase = new Set<string>(
    composeServices(base.compose.document).map(([name]) => name)
  );

  const added = includedAdditions(project, [base.compose, override.compose]);

  const baseInputs = new Map<ComposeRule, RuleInput>();
  const overrideInputs = new Map<ComposeRule, RuleInput>();

  for (const [rule, settings] of EFFECTIVE_SERVICE_RULES) {
    const removed = removedByOverride(
      settings,
      base.compose.document,
      override.compose.replacedPaths
    );

    const onBase = (name: string) => inBase.has(name) && !removed.has(name);

    baseInputs.set(rule, {
      content: servicesNamed(project, (name) => onBase(name) && !added(name)),
      locate: base.locate,
      project,
    });
    overrideInputs.set(rule, {
      content: servicesNamed(project, (name) => !(onBase(name) || added(name))),
      locate: locateRemovals(override.locate, removed),
      project,
    });
  }

  const basePaths = writtenPaths(base.compose.document);
  const overridePaths = writtenPaths(override.compose.document);

  const owner = (path: LocatorPath): ValueSource => {
    const source = sourceOf(path, resolvedBase, resolvedOverride);
    const writtenPath = source.side === "base" ? basePaths : overridePaths;

    return { ...source, path: writtenPath(source.path) };
  };

  for (const rule of MERGED_SERVICE_RULES) {
    baseInputs.set(rule, {
      content: project,
      locate: locateOwnValues("base", base.locate, owner),
    });
    overrideInputs.set(rule, {
      content: project,
      locate: locateOwnValues("override", override.locate, owner),
    });
  }

  return [
    inputsFor(base, project, baseInputs),
    inputsFor(override, project, overrideInputs),
  ];
};

const sharesService = (base: ComposeSource, overlay: ComposeSource) => {
  const inBase = new Set(
    composeServices(base.compose.document).map(([name]) => name)
  );

  const added = includedAdditions(base.compose.document, [overlay.compose]);

  return composeServices(overlay.compose.document).some(
    ([name]) => inBase.has(name) || added(name)
  );
};

const pairedInputs = (
  sources: readonly ComposeSource[],
  onWarning?: (message: string) => void
): Map<string, InputFor> => {
  const byFile = new Map(sources.map((source) => [source.file, source]));
  const inputs = new Map<string, InputFor>();

  for (const { base, override } of pairComposeFiles(
    sources.map((source) => source.file),
    onWarning
  )) {
    const baseSource = byFile.get(base);
    const overrideSource = byFile.get(override);

    if (baseSource === undefined || overrideSource === undefined) {
      continue;
    }

    const [baseInput, overrideInput] = pairInputs(baseSource, overrideSource);
    inputs.set(base, baseInput);
    inputs.set(override, overrideInput);
  }

  // `-f base -f overlay` loads no default override, and the base keeps the
  // input it has without the overlay. An overlay that names none of the
  // base's services, or of the services its base includes, is likely a
  // project of its own, so it is judged alone.
  for (const { base, overlay } of pairNamedOverlays(
    sources.map((source) => source.file)
  )) {
    const baseSource = byFile.get(base);
    const overlaySource = byFile.get(overlay);

    if (
      baseSource === undefined ||
      overlaySource === undefined ||
      !sharesService(baseSource, overlaySource)
    ) {
      continue;
    }

    inputs.set(overlay, pairInputs(baseSource, overlaySource)[1]);
  }

  return inputs;
};

/**
 * Runs the Compose rules over every Compose file of a scan and returns each
 * file's findings. A base file and the override Compose loads with it are
 * judged together by the rules that report a missing setting or a risky
 * value, so those rules see the service Compose runs. A `compose.<env>.yaml`
 * that extends the base's services is judged merged over the base. A file
 * whose content is not analyzable gets no findings.
 */
export const runComposeFiles = (
  sources: readonly ComposeSource[],
  settings: RuleSettings = {},
  onWarning?: (message: string) => void
): Map<string, Diagnostic[]> => {
  const reads = sources.map((written) => {
    const dotEnv = withDotEnv(written.dotenv);
    const { compose } = written;

    const source: ComposeSource = {
      ...written,
      compose: {
        ...compose,
        document: dotEnv.interpolate(compose.document),
        documents: compose.documents.map(dotEnv.interpolate),
      },
    };

    return { dotEnv, source, written };
  });

  const paired = pairedInputs(
    reads.map(({ source }) => source),
    onWarning
  );

  const results = new Map<string, Diagnostic[]>();

  for (const { dotEnv, source, written } of reads) {
    const inputFor = paired.get(source.file) ?? ownInputs(source);

    results.set(
      source.file,
      isAnalyzableCompose(source.compose.document)
        ? applyRules(
            source.file,
            (rule) =>
              AS_WRITTEN_RULES.has(rule)
                ? documentInputs(written)
                : inputFor(rule),
            settings,
            dotEnv.mask
          )
        : []
    );
  }

  return results;
};
