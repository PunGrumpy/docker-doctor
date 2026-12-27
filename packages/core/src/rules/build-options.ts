import type { BuildOptions } from "../parsers/build-scope";
import type { DockerfileRule } from "../types/index";

/** What the context of a rule says about how BuildKit reads the file. */
export const buildOptions = (
  context: Parameters<DockerfileRule["check"]>[2]
): BuildOptions => ({
  buildArgs: context?.build?.args,
  escapeCharacter: context?.directives?.escape,
});
