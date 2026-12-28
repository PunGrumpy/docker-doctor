import { DEFAULT_ESCAPE } from "../parsers/dockerfile-directives";
import type { DockerfileInstruction } from "../types/index";
import { readEnvFacts } from "./env-scopes";
import { isSecretName } from "./plain-names";
import type { Span } from "./redact-secrets";
import { findVariables, maskSpans } from "./redact-secrets";

const SETS_VARIABLES: ReadonlySet<string> = new Set(["ARG", "ENV"]);

// `API_TOKEN="$word"` refers to a variable, but a password can start with a dollar sign.
const findReferences = ({
  args,
  escapeCharacter = DEFAULT_ESCAPE,
  instruction,
}: DockerfileInstruction): Span[] =>
  findVariables(instruction, args, escapeCharacter).filter(
    ({ end, key, start }) =>
      isSecretName(key) && args.slice(start, end).includes("$")
  );

/**
 * The same instructions with a mask for each secret that a variable holds. A text that
 * resolves to something else with them has a secret in it, however many variables it
 * came through: `ARG API_TOKEN=<value>`, `ARG URL=https://host/$API_TOKEN` and
 * `ADD $URL /a`.
 */
export const maskVariables = (
  instructions: readonly DockerfileInstruction[]
): DockerfileInstruction[] => {
  const facts = readEnvFacts(instructions);

  return instructions.map((inst) => {
    const places = SETS_VARIABLES.has(inst.instruction)
      ? [
          ...findReferences(inst),
          ...(facts.get(inst.line)?.secrets ?? []).flatMap(
            (secret) => secret.places
          ),
        ]
      : [];

    return places.length === 0
      ? inst
      : { ...inst, args: maskSpans(inst.args, places) };
  });
};

/** `make` once, and only when something asks for it. */
export const lazily = <T>(make: () => T): (() => T) => {
  const made: T[] = [];

  return () => {
    if (made.length === 0) {
      made.push(make());
    }

    return made[0];
  };
};
