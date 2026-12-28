import type { Diagnostic, ProjectInfo } from "@docker-doctor/core";
import { redactComposeLines, redactSecretLines } from "@docker-doctor/core";

import { hasText } from "../text";

const NEWLINE = /\r?\n/u;

/** File contents that hold no secret, by their path. */
export type MaskedFiles = ReadonlyMap<string, string>;

/**
 * The text of each file with a finding, with no secret in it. The
 * whole file is masked because a value can sit on a line below its key, outside
 * the code frame's view of it. It takes seconds for a large project, so it must
 * not run in the main thread.
 */
export const maskFiles = (
  fileContents: Record<string, string>,
  diagnostics: readonly Diagnostic[],
  project: ProjectInfo
): MaskedFiles => {
  const composeFiles = new Set(project.composeFiles);
  const masked = new Map<string, string>();

  for (const file of new Set(diagnostics.map((d) => d.file))) {
    const content = fileContents[file];

    if (hasText(content)) {
      const lines = content.split(NEWLINE);

      const mask = composeFiles.has(file)
        ? redactComposeLines
        : redactSecretLines;

      masked.set(file, mask(lines).join("\n"));
    }
  }

  return masked;
};
