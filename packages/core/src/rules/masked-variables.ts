import type { BuildOptions } from "../parsers/build-scope";
import { DEFAULT_ESCAPE } from "../parsers/dockerfile-directives";
import { readOnbuildTrigger } from "../parsers/onbuild-trigger";
import { findMatches } from "../text";
import type { DockerfileInstruction } from "../types/index";
import type { ScanContext } from "./env-scopes";
import { readEnvFacts } from "./env-scopes";
import type { Span } from "./redact-secrets";
import { findVariables, looksSecret, maskSpans } from "./redact-secrets";

const SETS_VARIABLES: ReadonlySet<string> = new Set(["ARG", "ENV"]);

// `${DB_PASSWORD:-<value>}`, under any name.
const FILLED_NAME_RE = /\$\{(?<name>\w+)[^\w}]/gu;

const fillsSecret = (value: string): boolean =>
  findMatches(value, FILLED_NAME_RE).some(({ groups }) =>
    looksSecret(groups?.name ?? "")
  );

// A key with a variable in it can be any name.
const mayHoldSecret = (key: string, value: string): boolean =>
  key.includes("$") || looksSecret(key) || fillsSecret(value);

/**
 * What stands under the name of a secret, whether or not it reads as one. The rule for
 * secrets leaves out a URL, a path and a file, and each can have a token in it.
 */
const findNamedPlaces = (
  { escapeCharacter = DEFAULT_ESCAPE }: DockerfileInstruction,
  instruction: string,
  args: string
): Span[] =>
  findVariables(instruction, args, escapeCharacter).filter(
    ({ end, key, start }) =>
      start < end && mayHoldSecret(key, args.slice(start, end))
  );

type Facts = ReturnType<typeof readEnvFacts>;

const maskInstruction = (
  inst: DockerfileInstruction,
  facts: Facts
): DockerfileInstruction => {
  const text = inst.args.trimEnd();

  const { args, instruction } =
    (inst.instruction === "ONBUILD" ? readOnbuildTrigger(text) : null) ?? inst;

  if (!SETS_VARIABLES.has(instruction)) {
    return inst;
  }

  // The trigger is the end of the text behind `ONBUILD`.
  const offset =
    instruction === inst.instruction ? 0 : text.length - args.length;

  const places = [
    ...findNamedPlaces(inst, instruction, args),
    ...(facts.get(inst.line)?.secrets ?? []).flatMap((secret) => secret.places),
  ].map(({ end, start }) => ({ end: end + offset, start: start + offset }));

  return places.length === 0
    ? inst
    : { ...inst, args: maskSpans(inst.args, places) };
};

// The rules of one scan share the facts, so they share the file that is masked with them.
const maskedFiles = new WeakMap<Facts, readonly DockerfileInstruction[]>();

// The same instructions when they hold no secret.
const maskInstructions = (
  instructions: readonly DockerfileInstruction[],
  context: ScanContext
): readonly DockerfileInstruction[] => {
  const facts = readEnvFacts(instructions, context);
  const known = maskedFiles.get(facts);

  if (known !== undefined) {
    return known;
  }

  const masked = instructions.map((inst) => maskInstruction(inst, facts));

  const result = masked.every((inst, index) => inst === instructions[index])
    ? instructions
    : masked;

  maskedFiles.set(facts, result);

  return result;
};

/** A file and what its build passes to it. */
interface BuildText {
  /** What the rule gets, with the build in it. */
  context?: ScanContext;
  instructions: readonly DockerfileInstruction[];
  options: BuildOptions;
}

type Resolve<T> = (
  instructions: readonly DockerfileInstruction[],
  options: BuildOptions
) => T;

/**
 * What `resolve` gives for the same build with a mask for each secret that a variable
 * holds, and `plain`, what it gives without one, when there is none. A text that differs
 * has a secret in it, however many variables it came through: `ARG API_TOKEN=<value>`,
 * `ARG URL=https://host/$API_TOKEN` and `ADD $URL /a`. It runs once, and only when
 * something asks for it.
 */
export const resolveMasked = <T>(
  { context = {}, instructions, options }: BuildText,
  plain: T,
  resolve: Resolve<T>
): (() => T) => {
  const { build } = context;
  const made: T[] = [];

  const make = (): T => {
    const masked = maskInstructions(instructions, context);

    const isSame =
      masked === instructions &&
      [...(build?.args ?? [])].every(
        ([name, value]) => build?.maskedArgs.get(name) === value
      );

    return isSame
      ? plain
      : resolve(masked, { ...options, buildArgs: build?.maskedArgs });
  };

  return () => {
    if (made.length === 0) {
      made.push(make());
    }

    return made[0];
  };
};
