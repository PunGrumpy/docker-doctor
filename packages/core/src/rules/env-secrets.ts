import { splitEnvWords } from "../parsers/env-words";
import type {
  DockerfileContext,
  VariableValue,
} from "../parsers/variable-value";
import { readDockerfileValue } from "../parsers/variable-value";
import type { SecretPlace } from "./secret-keywords";
import { isLiteralSecret, isSecretKey } from "./secret-keywords";
import { findSecretsInValue } from "./variable-secrets";

/** A secret in the arguments of an ENV or ARG. */
export interface EnvSecret {
  key: string;
  /** Where the secret stands in the arguments. */
  places: readonly SecretPlace[];
  /** A `key=value` word goes on behind a blank when quotes or escapes cover it. */
  mayGoOn: boolean;
}

interface EnvVariable extends SecretPlace {
  isLegacy: boolean;
  key: string;
}

const BYTE_ORDER_MARK = "\uFEFF";

// The variables that an ENV or ARG gives a value. BuildKit reads `ENV KEY value` as
// the legacy form when the first word has no `=`, so a value such as base64 or a URL
// query may still contain one.
const readVariables = (
  instruction: string,
  args: string,
  escapeCharacter: string
): EnvVariable[] => {
  const words = splitEnvWords(args, escapeCharacter);
  const [first, second] = words;

  if (first === undefined) {
    return [];
  }

  // The mask takes a byte order mark for a blank, so it ends the key here too.
  const [key, ...rest] = args
    .slice(first.start, first.end)
    .split(BYTE_ORDER_MARK);

  if (instruction !== "ARG" && !key.includes("=")) {
    const start =
      rest.length === 0
        ? second?.start
        : first.start + key.length + BYTE_ORDER_MARK.length;

    return start === undefined
      ? []
      : [{ end: words.at(-1)?.end ?? start, isLegacy: true, key, start }];
  }

  return words.flatMap(({ end, start }) => {
    const equals = args.slice(start, end).indexOf("=");

    return equals > 0
      ? [
          {
            end,
            isLegacy: false,
            key: args.slice(start, start + equals),
            start: start + equals + 1,
          },
        ]
      : [];
  });
};

const WORD_RE = /\S+/gu;

// The `key=value` words of a value, as in `PGCONNINFO="host=db password=..."`, from the
// word at `from` on.
const findSecretWords = (value: VariableValue, from: number): EnvSecret[] =>
  [...value.text.matchAll(WORD_RE)]
    .slice(from)
    .flatMap(({ 0: word, index }) => {
      const equals = word.indexOf("=");
      const key = word.slice(0, Math.max(equals, 0));

      const place = {
        end: index + word.length,
        start: index + equals + 1,
      };

      return isSecretKey(key) && isLiteralSecret(word.slice(equals + 1))
        ? [{ key, mayGoOn: true, places: [value.locate(place)] }]
        : [];
    });

const findSecretsOf = (
  { isLegacy, key }: EnvVariable,
  value: VariableValue
): EnvSecret[] => {
  const places = findSecretsInValue(key, value);
  const words = findSecretWords(value, isLegacy ? 0 : 1);

  if (places.length === 0) {
    return words;
  }

  const isWhole = places[0].end - places[0].start === value.length;
  const secret = { key, mayGoOn: false, places };

  return isWhole ? [secret] : [secret, ...words];
};

/** A variable that an ENV or ARG sets, as BuildKit reads it. */
export interface EnvReading {
  key: string;
  /** The variables that are a part of its value. */
  names: ReadonlySet<string>;
  secrets: readonly EnvSecret[];
  text: string;
}

/**
 * The variables in the arguments of an ENV or ARG and their secrets. A value can carry
 * secret words of its own, as in `ENV PGCONNINFO host=db password=...`, and those name
 * the finding.
 */
export const readEnvSecrets = (
  instruction: string,
  args: string,
  context: DockerfileContext
): EnvReading[] =>
  readVariables(instruction, args, context.escapeCharacter).map((variable) => {
    const { end, key, start: from } = variable;
    const value = readDockerfileValue(args.slice(from, end), context);

    const secrets = findSecretsOf(variable, value).map((secret) => ({
      ...secret,
      places: secret.places.map((place) => ({
        end: from + place.end,
        start: from + place.start,
      })),
    }));

    return { key, names: value.names, secrets, text: value.text };
  });
