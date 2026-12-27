import type { DockerfileInstruction } from "../types/index";

interface OnbuildTrigger {
  args: string;
  instruction: string;
}

const TRIGGER_RE = /^\s*(?<instruction>[A-Za-z]+)\s+(?<args>\S[\s\S]*)$/u;

/** The instruction in the arguments of an `ONBUILD`, as the rules read it. */
export const readOnbuildTrigger = (text: string): OnbuildTrigger | null => {
  const { args = "", instruction = "" } = TRIGGER_RE.exec(text)?.groups ?? {};

  return instruction === ""
    ? null
    : { args, instruction: instruction.toUpperCase() };
};

/**
 * The trigger of an `ONBUILD` as an instruction of its own, on the same line. A
 * heredoc trigger keeps its header so rules read the body as data, as they do
 * for `ADD <<EOF`.
 */
export const toTriggerInstruction = (
  inst: DockerfileInstruction
): DockerfileInstruction | null => {
  const read =
    inst.instruction === "ONBUILD"
      ? readOnbuildTrigger(inst.args.trimEnd())
      : null;

  if (read === null) {
    return null;
  }

  const trigger: DockerfileInstruction = {
    args: read.args,
    instruction: read.instruction,
    line: inst.line,
    raw: inst.raw,
  };

  const heredocHeader =
    inst.heredocHeader === undefined
      ? undefined
      : readOnbuildTrigger(inst.heredocHeader.trimEnd())?.args;

  if (heredocHeader !== undefined) {
    trigger.heredocHeader = heredocHeader;
  }

  return trigger;
};
