import type { BuildOptions } from "../parsers/build-scope";
import { contextName } from "../parsers/image-ref";
import type { Stage } from "../parsers/stage-words";
import { imageBelow, namesCommand } from "../parsers/stage-words";
import type { DockerfileRule } from "../types/index";

export type RuleContext = Parameters<DockerfileRule["check"]>[2];

/** What the context of a rule says about how BuildKit reads the file. */
export const buildOptions = (context: RuleContext): BuildOptions => ({
  buildArgs: context?.build?.args,
  escapeCharacter: context?.directives?.escape,
});

// A named context of the build takes the place of the stage with its name.
const isReplaced = (stage: Stage, context: RuleContext): boolean => {
  const contexts = context?.build?.contexts;
  let current: Stage | undefined = stage;

  while (current !== undefined) {
    if (contexts?.has(contextName(current.name ?? "")) === true) {
      return true;
    }

    current = current.parent;
  }

  return false;
};

/** Whether a container of the image may start a command, as far as anyone knows. */
export const mayStart = (stage: Stage, context: RuleContext): boolean =>
  namesCommand(stage) ||
  context?.use?.setsCommand === true ||
  isReplaced(stage, context);

/** Whether the image may hold other stages than the ones this one builds on. */
export const mayHoldOthers = (stage: Stage, context: RuleContext): boolean =>
  context?.use?.anyStage === true ||
  imageBelow(stage).includes("$") ||
  isReplaced(stage, context);
