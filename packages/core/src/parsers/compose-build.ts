import type { ComposeValue } from "../types/index";
import { fillVariables } from "./compose-host-variables";
import { keyValues } from "./compose-overlay";
import {
  composeField,
  isComposeMapping,
  isComposeSequence,
} from "./compose-value";

/**
 * A setting as Compose reads it: each variable with its default, and `$$` as
 * `$`. `unknown` stands for a variable that only the environment sets.
 */
export const fillDefaults = (
  text: string,
  unknown: (name: string) => string
): string =>
  fillVariables(
    text,
    (name, operator, word) => {
      if (operator.endsWith("-")) {
        return word;
      }

      return operator.endsWith("+") ? "" : unknown(name);
    },
    "$"
  );

/** The value of a setting, or null when only the environment knows it. */
export const settledText = (value: ComposeValue | undefined): string | null => {
  if (
    value === undefined ||
    value === null ||
    isComposeMapping(value) ||
    isComposeSequence(value)
  ) {
    return null;
  }

  let isSettled = true;

  const text = fillDefaults(String(value), () => {
    isSettled = false;

    return "";
  });

  return isSettled ? text : null;
};

const entriesOf = (
  value: ComposeValue | undefined
): Map<string, ComposeValue | undefined> =>
  new Map(
    isComposeMapping(value) || isComposeSequence(value) ? keyValues(value) : []
  );

/** The arguments that `build.args` passes, as written. */
export const buildArguments = (
  build: ComposeValue | undefined
): Map<string, ComposeValue | undefined> =>
  entriesOf(composeField(build, "args"));

/** The named contexts of a build, as written. */
export const additionalContexts = (
  build: ComposeValue | undefined
): Map<string, ComposeValue | undefined> =>
  entriesOf(composeField(build, "additional_contexts"));

const IMAGE_CONTEXT = "docker-image://";

/** The image that the value of a named context stands for. */
export const contextImage = (value: string): string | undefined =>
  value.startsWith(IMAGE_CONTEXT)
    ? value.slice(IMAGE_CONTEXT.length)
    : undefined;

export const FRONTEND_ARGUMENT = "BUILDKIT_SYNTAX";

/**
 * The frontend that `build.args` selects. BuildKit takes it before the
 * `# syntax=` line of the Dockerfile. Null when only the environment knows it.
 */
export const frontendArgument = (
  build: ComposeValue | undefined
): string | null | undefined => {
  const args = buildArguments(build);

  return args.has(FRONTEND_ARGUMENT)
    ? (settledText(args.get(FRONTEND_ARGUMENT))?.trim() ?? null)
    : undefined;
};
