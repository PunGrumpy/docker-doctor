import { extendService } from "../parsers/compose-overlay";
import { isComposeMapping, isComposeString } from "../parsers/compose-value";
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
 * The service `name` and the services of the same file it extends, nearest
 * first. The chain stops at a service that is missing or extends another
 * file. A chain that loops is invalid Compose and holds `name` alone, so the
 * service is judged as written.
 */
export const extendsChain = (
  composeContent: ComposeValue,
  name: string
): string[] => chainIn(writtenServices(composeContent), name);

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
