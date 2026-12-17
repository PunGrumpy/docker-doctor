import { extendService } from "../parsers/compose-overlay";
import {
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import type { ComposeMapping, ComposeValue } from "../types/index";

// Compose casts these spellings to `true` (compose-go's `toBoolean`), so
// `privileged: "true"` and `privileged: yes` run the service privileged
// like `privileged: true` does. The YAML parser types only a bare `true`
// as a boolean.
const TRUE_SPELLINGS = new Set(["true", "y", "yes", "on"]);

export const isComposeTrue = (value: ComposeValue | undefined): boolean =>
  value === true ||
  (isComposeString(value) && TRUE_SPELLINGS.has(value.trim().toLowerCase()));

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

// A null body (`web:` with nothing under it) is an empty config. Scalar and
// array bodies are invalid Compose and are dropped.
const writtenServices = (
  composeContent: ComposeValue
): Map<string, ComposeMapping> => {
  const services = isComposeMapping(composeContent)
    ? composeContent.services
    : undefined;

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

const chainIn = (
  written: ReadonlyMap<string, ComposeMapping>,
  name: string
): string[] => {
  const chain = [name];
  let config = written.get(name);

  while (config !== undefined) {
    const parent = extendedName(config);

    if (parent === undefined || !written.has(parent)) {
      return chain;
    }

    if (chain.includes(parent)) {
      return [name];
    }

    chain.push(parent);
    config = written.get(parent);
  }

  return chain;
};

/**
 * Looks up, for a service `name`, it and the services of the same file it
 * extends, nearest first. The chain stops at a service that is missing or
 * extends another file. A chain that loops is invalid Compose and holds
 * `name` alone, so the service is judged as written.
 */
export const extendsChains = (
  composeContent: ComposeValue
): ((name: string) => string[]) => {
  const written = writtenServices(composeContent);

  return (name) => chainIn(written, name);
};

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
 */
export const composeServices = (
  composeContent: ComposeValue
): [string, ComposeMapping][] => {
  const written = writtenServices(composeContent);

  return [...written].map(([name, config]) => {
    const chain = chainIn(written, name);

    if (chain.length === 1) {
      return [name, config];
    }

    let merged: ComposeMapping = {};

    for (const service of chain.toReversed()) {
      merged = extendService(
        merged,
        ownSettings(written.get(service) ?? {}),
        name
      );
    }

    return [name, merged];
  });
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
 * The document with every service merged over the one it extends, ready to be
 * merged with another file without its services extending that file's.
 */
export const resolveExtends = (composeContent: ComposeValue): ComposeValue =>
  isComposeMapping(composeContent) && isComposeMapping(composeContent.services)
    ? {
        ...composeContent,
        services: Object.fromEntries(
          composeServices(composeContent).map(([name, config]) => [
            name,
            detachParent(config),
          ])
        ),
      }
    : composeContent;

/** A part of a Compose document whose settings the security rules judge. */
export interface ComposeUnit {
  config: ComposeMapping;
  /** How a message names it after the word "service". */
  label: string;
  /** Where it is in the document with `extends` resolved. */
  path: readonly (string | number)[];
}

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
              {
                config: entry,
                label: `'${name}' ${key} ${noun} ${index + 1}`,
                path: ["services", name, key, index],
              },
            ]
          : []
      )
    : [];
};

/**
 * Every container a document describes: each service and each `pre_start`
 * step, which runs in a container of its own. A step holds only what it sets
 * itself. What it takes from the service is judged on the service.
 */
export const composeContainers = (
  composeContent: ComposeValue
): ComposeUnit[] =>
  composeServices(composeContent).flatMap(([name, config]) => [
    { config, label: `'${name}'`, path: ["services", name] },
    ...listedUnits(name, config, "pre_start", "step"),
  ]);

/**
 * The `post_start` and `pre_stop` hooks of every service. Each is a command
 * run inside the service's container, so of the security settings it has
 * only `privileged` and `environment`.
 */
export const composeHooks = (composeContent: ComposeValue): ComposeUnit[] =>
  composeServices(composeContent).flatMap(([name, config]) =>
    ["post_start", "pre_stop"].flatMap((key) =>
      listedUnits(name, config, key, "hook")
    )
  );
