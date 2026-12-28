import { extendService } from "../parsers/compose-overlay";
import {
  composeField,
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import type { ComposeMapping, ComposeValue } from "../types/index";
import { resolvedComposeString } from "./compose-mounts";
import { quoteText } from "./quote-text";

// A service with a `provider` mapping is run by a Compose plugin or a
// platform, not as a container, so container settings mean nothing on it.
export const isProviderService = (config: ComposeMapping): boolean =>
  isComposeMapping(config.provider);

// The service a service extends in the same file. One that names a `file`
// extends a service of another file, which is not read here.
const extendedName = (config: ComposeMapping): string | undefined => {
  const { extends: parent } = config;

  if (isComposeString(parent)) {
    return parent;
  }

  if (
    isComposeMapping(parent) &&
    !("file" in parent) &&
    isComposeString(parent.service)
  ) {
    return parent.service;
  }

  return undefined;
};

/**
 * The sections whose entries are containers. A job holds the same settings as
 * a service, but runs to completion on a trigger, so it has no `restart` and
 * no `deploy` (compose-go `types/jobs.go`). An entry can extend another one of
 * its own section.
 */
export const CONTAINER_ROOTS = ["services", "jobs"] as const;

export type ContainerRoot = (typeof CONTAINER_ROOTS)[number];

// A null body (`web:` with nothing under it) is an empty config. Scalar and
// array bodies are invalid Compose and are dropped.
const writtenServices = (
  composeContent: ComposeValue,
  root: ContainerRoot
): Map<string, ComposeMapping> => {
  const services = composeField(composeContent, root);

  const written = new Map<string, ComposeMapping>();

  if (!isComposeMapping(services)) {
    return written;
  }

  for (const [name, config] of Object.entries(services)) {
    if (config === null || config === undefined) {
      written.set(name, {});
    } else if (isComposeMapping(config)) {
      written.set(name, config);
    }
  }

  return written;
};

const writtenParent = (
  written: ReadonlyMap<string, ComposeMapping>,
  name: string
): string | undefined => {
  const parent = extendedName(written.get(name) ?? {});

  return parent !== undefined && written.has(parent) ? parent : undefined;
};

/** The service of the same file that a service extends, if any. */
export type ParentOf = (name: string) => string | undefined;

// Each service is walked once, so a long chain takes time linear in its length.
const parentsIn = (written: ReadonlyMap<string, ComposeMapping>): ParentOf => {
  const parents = new Map<string, string | undefined>();
  const looping = new Set<string>();

  for (const start of written.keys()) {
    const chain = new Set<string>();
    let name: string | undefined = start;

    while (name !== undefined && !parents.has(name) && !chain.has(name)) {
      chain.add(name);
      name = writtenParent(written, name);
    }

    const isLoop = name !== undefined && (chain.has(name) || looping.has(name));

    for (const service of chain) {
      parents.set(
        service,
        isLoop ? undefined : writtenParent(written, service)
      );

      if (isLoop) {
        looping.add(service);
      }
    }
  }

  return (name) => parents.get(name);
};

/**
 * Looks up the service of the same file that a service extends. It is
 * undefined for one that extends a missing service or another file. A chain
 * that loops is invalid Compose, so each service that leads into the loop is
 * judged as written and has no parent.
 */
export const extendsParents = (
  composeContent: ComposeValue,
  root: ContainerRoot
): ParentOf => parentsIn(writtenServices(composeContent, root));

// The settings a service writes itself, without the `extends` that Compose
// drops once it has merged the parent in.
const ownSettings = (config: ComposeMapping): ComposeMapping =>
  Object.fromEntries(
    Object.entries(config).filter(([key]) => key !== "extends")
  );

/**
 * Narrows a compose document to its service entries. A service
 * with a null body (`web:` with nothing under it) is returned as an empty
 * config so rules still check it: it is the least-configured service in
 * the file, not a service to skip. Scalar and array bodies are invalid
 * compose and are dropped. A `services:` written as a YAML sequence is
 * invalid Compose and yields no services. A service that extends another
 * service of the document is returned merged over it, as Compose runs it.
 * The entries of `jobs` are read the same way.
 */
export const composeServices = (
  composeContent: ComposeValue,
  root: ContainerRoot = "services"
): [string, ComposeMapping][] => {
  const written = writtenServices(composeContent, root);
  const parentOf = parentsIn(written);
  const merged = new Map<string, ComposeMapping>();

  const mergedOver = (name: string): ComposeMapping => {
    const chain: string[] = [];
    let service: string | undefined = name;

    while (service !== undefined && !merged.has(service)) {
      chain.push(service);
      service = parentOf(service);
    }

    let config = service === undefined ? {} : (merged.get(service) ?? {});

    for (const child of chain.toReversed()) {
      config = extendService(
        config,
        ownSettings(written.get(child) ?? {}),
        child
      );
      merged.set(child, config);
    }

    return config;
  };

  return [...written].map(([name, config]) => [
    name,
    parentOf(name) === undefined ? config : mergedOver(name),
  ]);
};

// A parent that is still named after resolving is not in this file, such as
// one from an `include`. An empty `file` keeps the service marked as extending
// something unread, without matching a service that another file adds later.
const detachParent = (config: ComposeMapping): ComposeMapping => {
  const service = extendedName(config);

  return service === undefined
    ? config
    : { ...config, extends: { file: "", service } };
};

/**
 * The document with every service and job merged over the one it extends, ready
 * to be merged with another file without its services extending that file's.
 */
export const resolveExtends = (composeContent: ComposeValue): ComposeValue => {
  if (!isComposeMapping(composeContent)) {
    return composeContent;
  }

  const resolved = { ...composeContent };

  for (const root of CONTAINER_ROOTS) {
    if (isComposeMapping(composeContent[root])) {
      resolved[root] = Object.fromEntries(
        composeServices(composeContent, root).map(([name, config]) => [
          name,
          detachParent(config),
        ])
      );
    }
  }

  return resolved;
};

/** A part of a Compose document whose settings the security rules judge. */
export interface ComposeUnit {
  config: ComposeMapping;
  /** How a message names it after the word "service". */
  label: string;
  /** Where it is in the document with `extends` resolved. */
  path: readonly (string | number)[];
  /** How a message that starts with it names it. */
  subject: string;
}

const serviceUnit = (
  config: ComposeMapping,
  label: string,
  path: ComposeUnit["path"]
): ComposeUnit => ({ config, label, path, subject: `Service ${label}` });

const listedUnits = (
  name: string,
  config: ComposeMapping,
  key: string,
  noun: string
): ComposeUnit[] => {
  const entries = config[key];

  return isComposeSequence(entries)
    ? entries.flatMap((entry, index) =>
        isComposeMapping(entry)
          ? [
              serviceUnit(
                entry,
                `${quoteText(name)} ${key} ${noun} ${index + 1}`,
                ["services", name, key, index]
              ),
            ]
          : []
      )
    : [];
};

/**
 * Every container a document describes: each service, each job and each
 * `pre_start` step, which runs in a container of its own. A step holds only what it sets
 * itself. What it takes from the service is judged on the service.
 */
export const composeContainers = (
  composeContent: ComposeValue
): ComposeUnit[] => [
  ...composeServices(composeContent).flatMap(([name, config]) => [
    serviceUnit(config, quoteText(name), ["services", name]),
    ...listedUnits(name, config, "pre_start", "step"),
  ]),
  ...composeServices(composeContent, "jobs").map(([name, config]) => ({
    config,
    label: quoteText(name),
    path: ["jobs", name],
    subject: `Job ${quoteText(name)}`,
  })),
];

// `docker compose watch` runs the `exec` of a `sync+exec` trigger as it runs a
// hook (docker/compose `internal/devwatch/watch.go`).
const watchHooks = (name: string, config: ComposeMapping): ComposeUnit[] => {
  const triggers = composeField(config.develop, "watch");

  return isComposeSequence(triggers)
    ? triggers.flatMap((trigger, index) => {
        const exec = composeField(trigger, "exec");

        return composeField(trigger, "action") === "sync+exec" &&
          isComposeMapping(exec)
          ? [
              serviceUnit(exec, `${quoteText(name)} watch exec ${index + 1}`, [
                "services",
                name,
                "develop",
                "watch",
                index,
                "exec",
              ]),
            ]
          : [];
      })
    : [];
};

/**
 * The `post_start` and `pre_stop` hooks of every service and the commands its
 * `develop.watch` triggers run. Each is a command run inside the service's
 * container, so of the security settings it has only `privileged` and
 * `environment`.
 */
export const composeHooks = (composeContent: ComposeValue): ComposeUnit[] =>
  composeServices(composeContent).flatMap(([name, config]) => [
    ...["post_start", "pre_stop"].flatMap((key) =>
      listedUnits(name, config, key, "hook")
    ),
    ...watchHooks(name, config),
  ]);

// Compose hands a service with a `provider` over and creates no container for
// it (docker/compose `pkg/compose/reconcile.go`), so what such a service sets
// grants nothing.
const withoutProvided = (
  composeContent: ComposeValue,
  units: readonly ComposeUnit[]
): ComposeUnit[] => {
  const provided = new Set(
    composeServices(composeContent).flatMap(([name, config]) =>
      isProviderService(config) ? [name] : []
    )
  );

  return provided.size === 0
    ? [...units]
    : units.filter(
        ({ path: [root, name] }) =>
          root !== "services" || !provided.has(String(name))
      );
};

/** The containers that Compose starts itself. */
export const startedContainers = (
  composeContent: ComposeValue
): ComposeUnit[] =>
  withoutProvided(composeContent, composeContainers(composeContent));

/** The hooks that run in those containers. */
export const startedHooks = (composeContent: ComposeValue): ComposeUnit[] =>
  withoutProvided(composeContent, composeHooks(composeContent));

/** The services by the `container_name` they set. */
export const servicesByContainerName = (
  services: Iterable<readonly [string, ComposeMapping]>
): Map<string, string> => {
  const names = new Map<string, string>();

  for (const [name, { container_name: container }] of services) {
    const text = resolvedComposeString(container);

    if (text !== undefined) {
      names.set(text, name);
    }
  }

  return names;
};
