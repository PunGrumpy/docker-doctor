import {
  composeField,
  isComposeMapping,
  isComposeSequence,
  isComposeString,
} from "../parsers/compose-value";
import type { ComposeMapping, ComposeValue } from "../types/index";
import type { VolumeMount } from "./compose-mounts";
import { applyFoldsAndDefaults } from "./compose-mounts";
import type { ComposeUnit } from "./compose-services";
import { startedContainers } from "./compose-services";
import { quoteText } from "./quote-text";

/** The host file of a top-level config or secret, in one container. */
interface FileMount {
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

interface FileGrant {
  name: string;
  noun: (typeof FILE_RESOURCES)[number]["noun"];
  root: (typeof FILE_RESOURCES)[number]["root"];
  /** The path in the container. */
  target: string;
}

const fileGrant = (
  grant: ComposeValue,
  { noun, root, targetDir }: (typeof FILE_RESOURCES)[number]
): FileGrant | undefined => {
  const source = isComposeMapping(grant) ? grant.source : grant;

  if (!isComposeString(source)) {
    return undefined;
  }

  const written = composeField(grant, "target");
  const name = applyFoldsAndDefaults(source);

  const target =
    isComposeString(written) && written !== ""
      ? applyFoldsAndDefaults(written)
      : name;

  return {
    name,
    noun,
    root,
    target: target.startsWith("/") ? target : targetDir + target,
  };
};

/** The configs and secrets a container is given, wherever they come from. */
export const fileGrants = (config: ComposeMapping): FileGrant[] =>
  FILE_RESOURCES.flatMap((resource) => {
    const grants = config[resource.root];

    return isComposeSequence(grants)
      ? grants.flatMap((grant) => fileGrant(grant, resource) ?? [])
      : [];
  });

/**
 * Every config and secret that a container mounts from a host path. Compose
 * bind-mounts the `file` of each one read-only (docker/compose
 * `pkg/compose/create.go`, `buildContainerConfigMounts` and
 * `buildContainerSecretMounts`), whatever the path names.
 */
export const composeFileMounts = (composeContent: ComposeValue): FileMount[] =>
  startedContainers(composeContent).flatMap((unit) =>
    fileGrants(unit.config).flatMap(({ name, noun, root, target }) => {
      const resources = composeField(composeContent, root);
      const source = composeField(composeField(resources, name), "file");

      return isComposeString(source)
        ? [
            {
              mount: { readOnly: true, source, target, type: "bind" },
              owner: `${noun} ${quoteText(name)}`,
              path: [root, name, "file"],
              unit,
            },
          ]
        : [];
    })
  );
