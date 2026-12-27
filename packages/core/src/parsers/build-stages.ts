import type { DockerfileInstruction } from "../types/index";
import {
  collectGlobalArgDefaults,
  parseFromArgs,
  resolveFromVariables,
} from "./image-ref";

export interface BuildStage {
  base: string;
  from: DockerfileInstruction;
  /** What stands between the FROM of the stage and the next one. */
  instructions: DockerfileInstruction[];
  name: string | null;
  /** Index of the earlier stage this one builds FROM, or -1 for a fresh base. */
  parent: number;
}

/** The stages of a Dockerfile. A fragment with no FROM has none. */
export const collectStages = (
  instructions: DockerfileInstruction[]
): BuildStage[] => {
  const stages: BuildStage[] = [];
  const argDefaults = collectGlobalArgDefaults(instructions);
  // Where each name was first declared. A later stage with the same name
  // does not take it over.
  const firstIndexByName = new Map<string, number>();

  for (const inst of instructions) {
    if (inst.instruction === "FROM") {
      const { base, stage } = parseFromArgs(inst.args);

      const baseKey = resolveFromVariables(
        base ?? "",
        argDefaults
      ).toLowerCase();

      const name = stage?.toLowerCase() ?? null;
      const parent = firstIndexByName.get(baseKey) ?? -1;

      if (name !== null && !firstIndexByName.has(name)) {
        firstIndexByName.set(name, stages.length);
      }

      stages.push({
        base: baseKey,
        from: inst,
        instructions: [],
        name,
        parent,
      });
    } else {
      stages.at(-1)?.instructions.push(inst);
    }
  }

  return stages;
};

/**
 * The stages whose layers are in the image. The default build target is the last
 * stage, and its image contains every layer of the local stages it builds FROM.
 * Every other stage is discarded.
 */
export const shippedStages = (stages: BuildStage[]): BuildStage[] => {
  const shipped: BuildStage[] = [];
  let index = stages.length - 1;

  while (index >= 0) {
    shipped.push(stages[index]);
    index = stages[index].parent;
  }

  return shipped.toReversed();
};
