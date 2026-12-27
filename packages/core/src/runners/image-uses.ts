import nodePath from "node:path";

import { settledText } from "../parsers/compose-build";
import {
  composeField,
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import { contextName } from "../parsers/image-ref";
import { inlineTextOf } from "../parsers/inline-dockerfile";
import { joinPaths } from "../parsers/posix-path";
import { hasIncludes } from "../rules/compose-models";
import type { ComposeUnit } from "../rules/compose-services";
import { startedContainers } from "../rules/compose-services";
import type {
  ComposeMapping,
  ComposeValue,
  DockerfileUse,
} from "../types/index";

const { posix } = nodePath;

/** A project as Compose merges it, and the file that answers for it. */
export interface BuildProject {
  content: ComposeValue;
  file: string;
}

// The steps that a service starts first have a longer path.
const isService = ({ path }: Pick<ComposeUnit, "path">): boolean =>
  path.length === 2;

const isSet = (value: ComposeValue | undefined): boolean =>
  value !== undefined && value !== null;

const OUTSIDE_RE = /:|^(?:[/~]|github\.com\/)/u;

/**
 * The path of a Dockerfile that a service builds, from the root of the scan.
 * Undefined for a context that is no directory of the scan.
 */
export const dockerfilePathOf = (
  { config: { build } }: ComposeUnit,
  file: string,
  name: string
): string | undefined => {
  const directory = settledText(
    isComposeString(build) ? build : (composeField(build, "context") ?? ".")
  );

  return directory === null ||
    OUTSIDE_RE.test(directory) ||
    OUTSIDE_RE.test(name)
    ? undefined
    : joinPaths(posix.dirname(file), directory, name);
};

/**
 * The path of the file that the `build` of a service names. Undefined when it
 * writes its own text or nobody knows the name.
 */
export const scannedPath = (
  unit: ComposeUnit,
  file: string
): string | undefined => {
  const { build } = unit.config;

  if (
    !isService(unit) ||
    !(isComposeString(build) || isComposeMapping(build)) ||
    inlineTextOf(unit.config) !== undefined
  ) {
    return undefined;
  }

  const name = settledText(composeField(build, "dockerfile") ?? "Dockerfile");

  return name === null
    ? undefined
    : dockerfilePathOf(unit, file, name || "Dockerfile");
};

// The path of the Dockerfile an image comes from, or the text of an inline one.
// Null when the scan cannot tell.
type Origin = string | null;

/** What is done with the image that comes from a path or an inline text. */
export type ImageUses = (origin: string) => DockerfileUse;

const imageName = (image: ComposeValue | undefined): string | null => {
  const text = settledText(image);

  return text === null ? null : contextName(text);
};

const builtNames = ({ build, image }: ComposeMapping): (string | null)[] => {
  const tags = composeField(build, "tags");

  return [image, ...(isComposeSequence(tags) ? tags : [])].map(imageName);
};

// A setting may come from a service of another file, which is not read. Compose
// refuses a service with neither key unless another file adds one.
const isPartial = ({ config, path }: ComposeUnit): boolean =>
  isSet(config.extends) ||
  (isService({ path }) && !isSet(config.build) && !isSet(config.image));

const mayNameCommand = (unit: ComposeUnit): boolean =>
  isSet(unit.config.command) ||
  isSet(unit.config.entrypoint) ||
  isPartial(unit);

interface Container {
  /** Undefined for a container that builds nothing itself. */
  origin: Origin | undefined;
  /** The same for a service and the steps that it starts first. */
  service: string;
  unit: ComposeUnit;
}

const builtOrigin = (
  unit: ComposeUnit,
  file: string,
  isScanned: (path: string) => boolean
): Origin | undefined => {
  if (isPartial(unit)) {
    return null;
  }

  if (!isSet(unit.config.build)) {
    return undefined;
  }

  const text = inlineTextOf(unit.config);

  if (text !== undefined) {
    return text;
  }

  const path = scannedPath(unit, file);

  return path !== undefined && isScanned(path) ? path : null;
};

const readOriginsByName = (
  containers: readonly Container[]
): Map<string, Set<Origin>> => {
  const origins = new Map<string, Set<Origin>>();

  for (const { origin, unit } of containers) {
    for (const name of origin === undefined ? [] : builtNames(unit.config)) {
      if (name !== null && origin !== undefined) {
        origins.set(name, (origins.get(name) ?? new Set()).add(origin));
      }
    }
  }

  return origins;
};

const ANYWHERE: ReadonlySet<Origin> = new Set([null]);

// The images that each container can run in. A `pre_start` step without an image
// runs in that of its service.
const createOriginsOf = (
  containers: readonly Container[]
): ((container: Container) => ReadonlySet<Origin>) => {
  const byName = readOriginsByName(containers);

  const originsOf = ({ origin, unit: { config } }: Container) =>
    origin === undefined
      ? (byName.get(imageName(config.image) ?? "") ?? ANYWHERE)
      : new Set([origin]);

  const byService = new Map(
    containers.flatMap((container) =>
      isService(container.unit)
        ? [[container.service, originsOf(container)] as const]
        : []
    )
  );

  return (container) =>
    isSet(container.unit.config.image)
      ? originsOf(container)
      : (byService.get(container.service) ?? ANYWHERE);
};

/**
 * What the containers of a scan do with the image of a Dockerfile. One whose
 * image has no known origin may run any of them. So may one with
 * settings in another file, and one of a file that the project includes.
 */
export const readImageUses = (
  projects: readonly BuildProject[],
  isScanned: (path: string) => boolean = () => false
): ImageUses => {
  const containers = projects.flatMap(({ content, file }) =>
    startedContainers(content).map((unit) => ({
      origin: builtOrigin(unit, file, isScanned),
      service: JSON.stringify([file, ...unit.path.slice(0, 2)]),
      unit,
    }))
  );

  const isIncluding = projects.some(({ content }) => hasIncludes(content));
  const originsOf = createOriginsOf(containers);

  // Many containers can share one set, so each set is read once.
  const started = new Set(
    containers.flatMap((container) =>
      mayNameCommand(container.unit) ? [originsOf(container)] : []
    )
  );

  const commands = new Set([...started].flatMap((origins) => [...origins]));

  const anyStage =
    isIncluding || containers.some(({ origin }) => origin === null);

  const anyCommand = isIncluding || commands.has(null);

  return (origin) => ({
    anyStage,
    setsCommand: anyCommand || commands.has(origin),
  });
};
