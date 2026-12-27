import nodePath from "node:path";

import {
  composeField,
  isComposeMapping,
  isComposeString,
} from "../parsers/compose-value";
import { joinPaths, normalizePath } from "../parsers/posix-path";
import { applyFoldsAndDefaults } from "../rules/compose-mounts";
import { CONTAINER_ROOTS } from "../rules/compose-services";
import type { ComposeValue } from "../types/index";

const { posix } = nodePath;

const namesFile = (
  reference: ComposeValue | undefined,
  file: string
): boolean =>
  // compose-go reads a null `file` as none.
  reference === null ||
  (isComposeString(reference) &&
    joinPaths(posix.dirname(file), applyFoldsAndDefaults(reference)) ===
      normalizePath(file));

const extendWithinFile = (
  config: ComposeValue | undefined,
  file: string
): ComposeValue | undefined => {
  const parent = composeField(config, "extends");

  if (
    !(
      isComposeMapping(config) &&
      isComposeMapping(parent) &&
      namesFile(parent.file, file)
    )
  ) {
    return config;
  }

  return {
    ...config,
    extends: Object.fromEntries(
      Object.entries(parent).filter(([key]) => key !== "file")
    ),
  };
};

/**
 * The document with `extends: { file: <this file>, service: web }` written as
 * `extends: { service: web }`, which is how Compose resolves it. A parent that
 * still names a `file` is then one of another file, which is not read.
 */
export const extendOwnFile = (
  document: ComposeValue,
  file: string
): ComposeValue => {
  if (!isComposeMapping(document)) {
    return document;
  }

  const resolved = { ...document };

  for (const root of CONTAINER_ROOTS) {
    const section = document[root];

    if (isComposeMapping(section)) {
      resolved[root] = Object.fromEntries(
        Object.entries(section).map(([name, config]) => [
          name,
          extendWithinFile(config, file),
        ])
      );
    }
  }

  return resolved;
};
