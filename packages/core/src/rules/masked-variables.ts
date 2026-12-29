import type { BuildOptions } from "../parsers/build-scope";
import { DEFAULT_ESCAPE } from "../parsers/dockerfile-directives";
import { readOnbuildTrigger } from "../parsers/onbuild-trigger";
import { findMatches } from "../text";
import type { DockerfileBuild, DockerfileInstruction } from "../types/index";
import { isPairName } from "./connection-secrets";
import { findVariables, looksSecret, maskSpans } from "./redact-secrets";

const SETS_VARIABLES: ReadonlySet<string> = new Set(["ARG", "ENV"]);

// `${DB_PASSWORD:-<value>}` and `host=db password=<value>`, under any name.
const INNER_NAME_RE = /\$\{(?<filled>\w+)[^\w}]|(?<pair>[\w.-]{1,64})["']?=/gu;

const holdsSecretName = (value: string): boolean =>
  findMatches(value, INNER_NAME_RE).some(
    ({ groups: { filled = "", pair = "" } = {} }) =>
      looksSecret(filled || pair) || isPairName(pair)
  );

// Whether or not the value reads as a secret: the rule for secrets leaves out a URL, a
// path and a file, and each can have a token in it. A key with a variable in it can be
// any name.
const isNamedSecret = (key: string, value: string): boolean =>
  value !== "" &&
  (key.includes("$") || looksSecret(key) || holdsSecretName(value));

const maskInstruction = (
  inst: DockerfileInstruction
): DockerfileInstruction => {
  const { escapeCharacter = DEFAULT_ESCAPE } = inst;
  const text = inst.args.trimEnd();

  const { args, instruction } =
    (inst.instruction === "ONBUILD" ? readOnbuildTrigger(text) : null) ?? inst;

  if (!SETS_VARIABLES.has(instruction)) {
    return inst;
  }

  const secrets = findVariables(instruction, args, escapeCharacter).filter(
    ({ end, key, start }) => isNamedSecret(key, args.slice(start, end))
  );

  // The trigger is the end of the text behind `ONBUILD`.
  const offset =
    instruction === inst.instruction ? 0 : text.length - args.length;

  return secrets.length === 0
    ? inst
    : {
        ...inst,
        args: maskSpans(
          inst.args,
          secrets.map(({ end, start }) => ({
            end: end + offset,
            start: start + offset,
          }))
        ),
      };
};

/** A file, and the build that passes arguments to it. */
interface BuildText {
  build?: DockerfileBuild;
  instructions: readonly DockerfileInstruction[];
  options?: BuildOptions;
}

type Resolve<T> = (
  instructions: readonly DockerfileInstruction[],
  options: BuildOptions
) => T;

/**
 * What `resolve` gives for the same build with a mask for each value that stands under
 * the name of a secret. `plain` is what it gives without one. A text that differs has a
 * secret in it, however many variables it came through: `ARG API_TOKEN=<value>`,
 * `ARG URL=https://host/$API_TOKEN` and `ADD $URL /a`. It runs once, and only when a
 * rule asks for it.
 */
export const resolveMasked = <T>(
  { build, instructions, options = {} }: BuildText,
  plain: T,
  resolve: Resolve<T>
): (() => T) => {
  const made: T[] = [];

  const make = (): T => {
    const masked = instructions.map(maskInstruction);

    const isSame =
      masked.every((inst, index) => inst === instructions[index]) &&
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
