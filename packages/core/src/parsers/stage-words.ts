import type { DockerfileInstruction } from "../types/index";
import { parseAddArgs } from "./add-args";
import type { BuildOptions } from "./build-scope";
import {
  BuildScope,
  collectDeclaredNames,
  declareArgs,
  expandIn,
  readGlobalScope,
  setEnv,
} from "./build-scope";
import type { Scope, Word } from "./expand-word";
import { parseFromArgs, resolveFromVariables } from "./image-ref";
import { toTriggerInstruction } from "./onbuild-trigger";

export interface StageWord {
  // Null when BuildKit fails on the word.
  word: Word | null;
  written: string;
}

export interface StageAdd {
  /** What `--checksum` holds, or undefined without the flag. */
  checksum: Word | null | undefined;
  line: number;
  sources: StageWord[];
}

export interface Stage {
  /** Each ADD, those behind an ONBUILD included. */
  adds: StageAdd[];
  /** The base with the value of each variable that the file settles. */
  base: string;
  /** The FROM, or the last USER that the stage runs, as behind an ONBUILD. */
  line: number;
  name: string | undefined;
  /** The stage of this file that the base names. */
  parent: Stage | undefined;
  /** The last USER of the stage and of those it builds on. */
  user?: StageWord;
}

interface OpenStage extends Stage {
  // The stages built on this one.
  children: OpenStage[];
  instructions: DockerfileInstruction[];
}

interface Build {
  declaredNames: ReadonlySet<string>;
  globalScope: Scope;
  options: BuildOptions;
  scope: BuildScope;
}

// Leaves each variable as written, and drops the quotes around it.
const AS_WRITTEN: Scope = { get: () => ({ state: "set" }) };

const readAdd = (
  { args, heredocHeader, line }: DockerfileInstruction,
  scope: Scope,
  options: BuildOptions
): StageAdd => {
  const { checksum, sources } = parseAddArgs(heredocHeader ?? args);

  return {
    checksum:
      checksum === undefined ? undefined : expandIn(checksum, scope, options),
    line,
    sources: sources.map((source) => ({
      word: expandIn(source, scope, options),
      written: expandIn(source, AS_WRITTEN, options)?.text ?? source,
    })),
  };
};

// BuildKit gives each stage a PATH when its base image sets none.
const createImageScope = (declaredNames: ReadonlySet<string>): BuildScope => {
  const scope = new BuildScope(declaredNames);

  scope.set("PATH", { state: "set" });

  return scope;
};

const runInstruction = (
  inst: DockerfileInstruction,
  stage: OpenStage,
  { declaredNames, globalScope, options, scope }: Build
): void => {
  const { args, instruction, line } = inst;

  if (instruction === "ARG") {
    declareArgs(args, scope, options, globalScope);
  } else if (instruction === "ENV") {
    setEnv(args, scope, options);
  } else if (instruction === "USER") {
    const written = args.trim();

    stage.line = line;
    stage.user = { word: expandIn(written, scope, options), written };
  } else if (instruction === "ADD") {
    stage.adds.push(readAdd(inst, scope, options));
  } else if (instruction === "ONBUILD") {
    const trigger = toTriggerInstruction(inst);

    // An image keeps the trigger for builds that do not see these variables.
    if (trigger?.instruction === "ADD") {
      stage.adds.push(
        readAdd(trigger, createImageScope(declaredNames), options)
      );
    }
  }
};

const splitStages = (
  instructions: readonly DockerfileInstruction[],
  globalScope: Scope,
  options: BuildOptions
): OpenStage[] => {
  const stages: OpenStage[] = [];
  const stagesByName = new Map<string, OpenStage>();

  const openStage = (line: number, base = "", name?: string): void => {
    const parent = stagesByName.get(base.toLowerCase());

    const stage: OpenStage = {
      adds: [],
      base,
      children: [],
      instructions: [],
      line,
      name,
      parent,
    };

    parent?.children.push(stage);
    stages.push(stage);

    if (name !== undefined) {
      stagesByName.set(name, stage);
    }
  };

  // BuildKit refuses a file without a FROM. Its instructions make one stage.
  if (!instructions.some(({ instruction }) => instruction === "FROM")) {
    openStage(instructions[0]?.line ?? 1);
  }

  for (const inst of instructions) {
    if (inst.instruction === "FROM") {
      const { base, stage: name } = parseFromArgs(inst.args);

      openStage(
        inst.line,
        resolveFromVariables(base ?? "", globalScope, options.escapeCharacter),
        name?.toLowerCase()
      );
    } else {
      stages.at(-1)?.instructions.push(inst);
    }
  }

  return stages;
};

// Where the stages built on this one start, which is behind its triggers. They run
// once for all of them, as many stages can share one with many triggers.
const startChildren = (stage: OpenStage, build: Build): void => {
  const start: OpenStage = { ...stage, adds: [] };

  for (const inst of stage.children.length > 0 ? stage.instructions : []) {
    const trigger = toTriggerInstruction(inst);

    if (trigger !== null) {
      runInstruction(trigger, start, build);
    }
  }

  for (const child of stage.children) {
    child.line = start.user === stage.user ? child.line : start.line;
    child.user = start.user;
  }
};

// Runs each stage behind the one it builds on. The steps stand in for recursion,
// since a file can build thousands of stages on each other.
const runStages = (stages: readonly OpenStage[], build: Build): void => {
  const { scope } = build;
  const steps: (() => void)[] = [];

  const runStage = (stage: OpenStage): void => {
    const start = scope.mark();

    for (const inst of stage.instructions) {
      runInstruction(inst, stage, build);
    }

    startChildren(stage, build);

    // The last step is the first to run.
    steps.push(() => {
      scope.restore(start);
    });

    for (const child of stage.children) {
      steps.push(() => {
        runStage(child);
      });
    }
  };

  for (const stage of stages) {
    if (stage.parent === undefined) {
      runStage(stage);
    }

    for (let step = steps.pop(); step !== undefined; step = steps.pop()) {
      step();
    }
  }
};

/**
 * The stages of a Dockerfile in file order, with the words of each one as
 * BuildKit resolves them (`dispatch` in frontend/dockerfile/dockerfile2llb/
 * convert.go). An `ARG` or `ENV` counts from its line on, and a stage built on
 * another one starts with the variables and the user of that one, and then runs
 * its ONBUILD triggers.
 */
export const resolveStages = (
  instructions: readonly DockerfileInstruction[],
  options: BuildOptions = {}
): Stage[] => {
  const globalScope = readGlobalScope(instructions, options);
  const stages = splitStages(instructions, globalScope, options);
  const declaredNames = collectDeclaredNames(instructions, options);

  runStages(stages, {
    declaredNames,
    globalScope,
    options,
    scope: createImageScope(declaredNames),
  });

  return stages;
};
