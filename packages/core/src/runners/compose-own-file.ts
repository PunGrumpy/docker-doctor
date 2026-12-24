import nodePath from "node:path";

import {
  composeField,
  isComposeMapping,
  isComposeString,
} from "../parsers/compose-value";
import { applyFoldsAndDefaults } from "../rules/compose-mounts";
import type { ComposeValue } from "../types/index";

const { posix } = nodePath;

const namesFile = (
  reference: ComposeValue | undefined,
  file: string
): boolean =>
  // compose-go reads a null `file` as none.
  reference === null ||
  (isComposeString(reference) &&
    posix.join(posix.dirname(file), applyFoldsAndDefaults(reference)) ===
      posix.normalize(file));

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

  // The two sections whose entries extend one another (compose-go
  // `loader/extends.go`).
  for (const root of ["services", "jobs"]) {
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
