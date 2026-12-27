import type { DockerfileInstruction } from "../types/index";
import {
  BuildScope,
  collectDeclaredNames,
  declareArgs,
  expandIn,
  readGlobalScope,
  setEnv,
} from "./build-scope";
import { collectStages } from "./build-stages";
import { splitShellWords } from "./shell-words";

/** What `docker build` without a `--build-arg` knows at one instruction. */
export interface StageVariables {
  /** The text with each known variable in place. An unknown one stays. */
  expand: (text: string) => string;
  /** The value that a RUN sees. */
  get: (name: string) => string | undefined;
}

/**
 * The `NAME=value` words of one ENV. The legacy `ENV NAME value` form has a
 * single variable whose value is the rest of the line. Splitting the words the
 * way a shell does keeps a quoted value, such as `FOO="a NODE_ENV=dev"`, in the
 * one word of the variable it belongs to.
 */
export const envAssignments = (args: string): string[] => {
  const words = splitShellWords(args);
  const [first, ...rest] = words;

  if (first === undefined || first.includes("=")) {
    return words;
  }

  return [`${first}=${rest.join(" ")}`];
};

const toStageVariables = (scope: BuildScope): StageVariables => ({
  expand: (text) => expandIn(text, scope, {})?.text ?? text,
  get: (name) => scope.get(name)?.value?.text,
});

interface OpenStage {
  children: number[];
  mark: number;
}

/**
 * Calls `visit` for each instruction with the variables it sees and the index
 * of its stage, which is -1 in front of the first FROM. A stage comes behind the
 * one it builds on, which is not always the order of the file. The variables are
 * good for the time of the call.
 */
export const visitWithVariables = (
  instructions: DockerfileInstruction[],
  visit: (
    inst: DockerfileInstruction,
    variables: StageVariables,
    stage: number
  ) => void
): void => {
  const globalScope = readGlobalScope(instructions);
  const scope = new BuildScope(collectDeclaredNames(instructions, {}));
  const variables = toStageVariables(scope);
  const stages = collectStages(instructions);
  const children: number[][] = stages.map(() => []);
  const roots: number[] = [];

  for (const [index, { parent }] of stages.entries()) {
    (children[parent] ?? roots).push(index);
  }

  const visitAll = (own: DockerfileInstruction[], stage: number): void => {
    for (const inst of own) {
      visit(inst, variables, stage);

      if (inst.instruction === "ENV") {
        setEnv(inst.args, scope, {});
      } else if (inst.instruction === "ARG") {
        declareArgs(inst.args, scope, {}, globalScope);
      }
    }
  };

  const firstFrom = instructions.findIndex(
    ({ instruction }) => instruction === "FROM"
  );

  visitAll(
    firstFrom === -1 ? instructions : instructions.slice(0, firstFrom),
    -1
  );
  scope.restore(0);

  const open: OpenStage[] = [{ children: roots.toReversed(), mark: 0 }];

  for (let last = open.at(-1); last !== undefined; last = open.at(-1)) {
    const stage = last.children.pop();

    scope.restore(last.mark);

    if (stage === undefined) {
      open.pop();
    } else {
      visitAll(stages[stage].instructions, stage);
      open.push({
        children: children[stage].toReversed(),
        mark: scope.mark(),
      });
    }
  }
};
