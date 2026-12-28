import type { BuildOptions } from "../parsers/build-scope";
import { DEFAULT_ESCAPE } from "../parsers/dockerfile-directives";
import { readOnbuildTrigger } from "../parsers/onbuild-trigger";
import { findMatches } from "../text";
import type { DockerfileBuild, DockerfileInstruction } from "../types/index";
import { readEnvFacts } from "./env-scopes";
import { isPlainValue, REFERENCE_RE } from "./plain-names";
import type { Span } from "./redact-secrets";
import { findVariables, looksSecret, maskSpans } from "./redact-secrets";

const SETS_VARIABLES: ReadonlySet<string> = new Set(["ARG", "ENV"]);

const QUOTES_RE = /["']/gu;

// `${DB_PASSWORD:-<value>}`, under any name.
const FILLED_NAME_RE = /\$\{(?<name>\w+)[^\w}]/gu;

const fillsSecret = (value: string): boolean =>
  findMatches(value, FILLED_NAME_RE).some(({ groups }) =>
    looksSecret(groups?.name ?? "")
  );

// A key with a variable in it can be any name.
const mayHoldSecret = (key: string, value: string): boolean => {
  if (key.includes("$") || fillsSecret(value)) {
    return true;
  }

  if (!looksSecret(key)) {
    return false;
  }

  const text = value.replaceAll(QUOTES_RE, "");

  // `AUTH_IMAGE=$BASE` says nothing about what it holds.
  const isVariable = text.replaceAll(REFERENCE_RE, "") === "";

  return isVariable || !isPlainValue(key, text.replaceAll(REFERENCE_RE, "1"));
};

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

// The rules for a base image, a user and a download read the same file.
const maskedFiles = new WeakMap<
  readonly DockerfileInstruction[],
  readonly DockerfileInstruction[]
>();

// The same instructions when they hold no secret.
const maskInstructions = (
  instructions: readonly DockerfileInstruction[]
): readonly DockerfileInstruction[] => {
  const known = maskedFiles.get(instructions);

  if (known !== undefined) {
    return known;
  }

  const facts = readEnvFacts(instructions);
  const masked = instructions.map((inst) => maskInstruction(inst, facts));

  const result = masked.every((inst, index) => inst === instructions[index])
    ? instructions
    : masked;

  maskedFiles.set(instructions, result);

  return result;
};

/** A file and what its build passes to it. */
interface BuildText {
  build?: DockerfileBuild;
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
  { build, instructions, options }: BuildText,
  plain: T,
  resolve: Resolve<T>
): (() => T) => {
  const made: T[] = [];

  const make = (): T => {
    const masked = maskInstructions(instructions);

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
