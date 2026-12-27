import {
  composeField,
  isComposeMapping,
  isComposeString,
} from "../parsers/compose-value";
import { topLevelModels } from "../rules/compose-models";
import { composeContainers } from "../rules/compose-services";
import type { ComposeValue, DockerfileInstruction } from "../types/index";

// The score averages the penalty over the files the rules could check. A
// file with nothing to check (empty, comment-only, a stub) has no findings
// by design, so counting it would pull the average toward 100.

export const isAnalyzableDockerfile = (
  instructions: DockerfileInstruction[]
): boolean => instructions.length > 0;

const entries = (value: ComposeValue | undefined): ComposeValue[] =>
  isComposeMapping(value)
    ? Object.values(value).filter((entry) => entry !== undefined)
    : [];

// A volume, config or secret can bind a host path. An override that holds
// nothing else still changes what the services of its base mount.
const bindsHostPath = (composeContent: ComposeValue): boolean =>
  entries(composeField(composeContent, "volumes")).some((volume) =>
    isComposeMapping(composeField(volume, "driver_opts"))
  ) ||
  ["configs", "secrets"].some((root) =>
    entries(composeField(composeContent, root)).some((resource) =>
      isComposeString(composeField(resource, "file"))
    )
  );

// The Compose rules read `services`, `jobs`, the top-level `models`, the host paths of
// `volumes`, `configs` and `secrets`, and the `version` key. A document with
// none of them, or one that is not a mapping, gives them nothing to check.
export const isAnalyzableCompose = (composeContent: ComposeValue): boolean => {
  if (!isComposeMapping(composeContent)) {
    return false;
  }

  return (
    composeContainers(composeContent).length > 0 ||
    Object.keys(topLevelModels(composeContent)).length > 0 ||
    bindsHostPath(composeContent) ||
    "version" in composeContent
  );
};
