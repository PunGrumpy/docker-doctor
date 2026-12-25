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
