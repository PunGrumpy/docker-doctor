import type { DockerfileInstruction } from "../types/index";
import type { BuildOptions } from "./build-scope";
import { readGlobalScope } from "./build-scope";
import { parseFromArgs, resolveFromVariables } from "./image-ref";

export interface BuildStage {
  /** The base with the value of each variable that the file settles. */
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
  instructions: readonly DockerfileInstruction[],
  options: BuildOptions = {}
): BuildStage[] => {
  const stages: BuildStage[] = [];
  const globalScope = readGlobalScope(instructions, options);
  // BuildKit takes the nearest stage above that has the name (`addState` in
  // frontend/dockerfile/dockerfile2llb/convert.go).
  const indexByName = new Map<string, number>();

  for (const inst of instructions) {
    if (inst.instruction === "FROM") {
      const { base: written, stage } = parseFromArgs(inst.args);

      const base = resolveFromVariables(
        written ?? "",
        globalScope,
        options.escapeCharacter
      );

      const name = stage?.toLowerCase() ?? null;
      const parent = indexByName.get(base.toLowerCase()) ?? -1;

      if (name !== null) {
        indexByName.set(name, stages.length);
      }

      stages.push({ base, from: inst, instructions: [], name, parent });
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
