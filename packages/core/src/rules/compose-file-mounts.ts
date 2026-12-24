import {
  composeField,
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import type { ComposeValue } from "../types/index";
import type { VolumeMount } from "./compose-mounts";
import { applyFoldsAndDefaults } from "./compose-mounts";
import type { ComposeUnit } from "./compose-services";
import { startedContainers } from "./compose-services";

/** The host file of a top-level config or secret, in one container. */
export interface FileMount {
  mount: VolumeMount;
  /** The config or secret, as a message names it. */
  owner: string;
  /** Where the host path is written. */
  path: readonly string[];
  /** The container that mounts it. */
  unit: ComposeUnit;
}

const FILE_RESOURCES = [
  { noun: "Config", root: "configs", targetDir: "/" },
  { noun: "Secret", root: "secrets", targetDir: "/run/secrets/" },
] as const;

const grantFields = (
  grant: ComposeValue
): { name: string; target: string } | undefined => {
  const source = isComposeMapping(grant) ? grant.source : grant;

  if (!isComposeString(source)) {
    return undefined;
  }

  const target = composeField(grant, "target");
  const name = applyFoldsAndDefaults(source);

  return {
    name,
    target:
      isComposeString(target) && target !== ""
        ? applyFoldsAndDefaults(target)
        : name,
  };
};

/**
 * Every config and secret that a container mounts from a host path. Compose
 * bind-mounts the `file` of each one read-only (docker/compose
 * `pkg/compose/create.go`, `buildContainerConfigMounts` and
 * `buildContainerSecretMounts`), whatever the path names.
 */
export const composeFileMounts = (
  composeContent: ComposeValue
): FileMount[] => {
  const containers = startedContainers(composeContent);

  return FILE_RESOURCES.flatMap(({ noun, root, targetDir }) => {
    const resources = composeField(composeContent, root);

    return containers.flatMap((unit) => {
      const grants = unit.config[root];

      if (!isComposeSequence(grants)) {
        return [];
      }

      return grants.flatMap((grant): FileMount[] => {
        const fields = grantFields(grant);

        const source =
          fields && composeField(composeField(resources, fields.name), "file");

        if (fields === undefined || !isComposeString(source)) {
          return [];
        }

        const { name, target } = fields;

        return [
          {
            mount: {
              readOnly: true,
              source,
              target: target.startsWith("/") ? target : targetDir + target,
              type: "bind",
            },
            owner: `${noun} '${name}'`,
            path: [root, name, "file"],
            unit,
          },
        ];
      });
    });
  });
};
