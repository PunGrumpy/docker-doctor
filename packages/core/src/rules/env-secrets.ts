import { splitEnvWords } from "../parsers/env-words";
import type {
  DockerfileContext,
  VariableValue,
} from "../parsers/variable-value";
import { readDockerfileValue, UNKNOWN } from "../parsers/variable-value";
import type { SecretPlace } from "./secret-keywords";
import { isLiteralSecret, isSecretKey } from "./secret-keywords";
import { findNamedSecrets, findDirectSecrets } from "./variable-secrets";

/** A secret in the arguments of an ENV or ARG. */
export interface EnvSecret {
  key: string;
  /** Where the secret stands in the arguments. */
  places: readonly SecretPlace[];
  /** A `key=value` word goes on behind a blank when quotes or escapes cover it. */
  mayGoOn: boolean;
}

interface EnvVariable extends SecretPlace {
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
      : [{ end: words.at(-1)?.end ?? start, key, start }];
  }

  return words.flatMap(({ end, start }) => {
    const equals = args.slice(start, end).indexOf("=");

    return equals > 0
      ? [
          {
            end,
            key: args.slice(start, start + equals),
            start: start + equals + 1,
          },
        ]
      : [];
  });
};

const WORD_RE = /\S+/gu;

const NAME_BREAK_RE = /[^\w.-]/u;

// The name at the end of `https://api.example.com/v1?access_token`.
const lastName = (key: string): string =>
  key.split(NAME_BREAK_RE).at(-1) ?? key;

const OPENING_QUOTE_RE = /^["']/u;
const PAIR_END_RE = /["',;&]/u;

// The value of a pair, without the pairs behind it in the same word, as in
// `token=,region=eu` or `["--password=$PW","--user=app"]`.
const readPairValue = (text: string): string => {
  const value = text.replace(OPENING_QUOTE_RE, "");
  const end = value.search(PAIR_END_RE);

  return end !== -1 && value.includes("=", end) ? value.slice(0, end) : text;
};

const isWhole = (
  { end, start }: SecretPlace,
  { length }: VariableValue
): boolean => end - start === length;

// The `key=value` words of a value, as in `PGCONNINFO="host=db password=..."`.
const findSecretWords = (value: VariableValue): EnvSecret[] =>
  [...value.text.matchAll(WORD_RE)].flatMap(({ 0: word, index }) => {
    const equals = word.indexOf("=");
    const key = word.slice(0, Math.max(equals, 0));

    const place = {
      end: index + word.length,
      start: index + equals + 1,
    };

    return isSecretKey(key) &&
      isLiteralSecret(readPairValue(word.slice(equals + 1)))
      ? [
          {
            key: lastName(key),
            mayGoOn: true,
            places: [value.locate(place)],
          },
        ]
      : [];
  });

interface FoundSecrets {
  /** The places of secrets that another finding stands for. */
  hidden: readonly SecretPlace[];
  secrets: readonly EnvSecret[];
}

// A secret word names its finding. Without one, the variable does.
const findSecretsOf = (key: string, value: VariableValue): FoundSecrets => {
  const direct = findDirectSecrets(key, value);

  if (direct[0] !== undefined && isWhole(direct[0], value)) {
    return {
      hidden: [],
      secrets: [{ key, mayGoOn: false, places: direct }],
    };
  }

  const words = findSecretWords(value);
  const named = findNamedSecrets(key, value);
  const places = words.length === 0 ? [...direct, ...named] : direct;

  return {
    hidden: words.length === 0 ? [] : named,
    secrets:
      places.length === 0 ? words : [{ key, mayGoOn: false, places }, ...words],
  };
};

// `ENV DSN=Server=my db;Password=ab` without quotes sets a variable named
// `db;Password`, and the message must not quote the end of the value in front.
const withoutValue = (key: string): string => key.split(";").at(-1) ?? key;

/** A variable that an ENV or ARG sets, as BuildKit reads it. */
export interface EnvReading {
  /** The places of secrets that another finding stands for. */
  hidden: readonly SecretPlace[];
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
    const { end, start: from } = variable;
    // BuildKit takes the quotes out of a key too.
    const { text } = readDockerfileValue(variable.key, context);
    const key = text.includes(UNKNOWN) ? variable.key : text;
    const value = readDockerfileValue(args.slice(from, end), context);

    const { hidden, secrets } = findSecretsOf(key, value);

    const moved = (places: readonly SecretPlace[]): SecretPlace[] =>
      places.map((place) => ({
        end: from + place.end,
        start: from + place.start,
      }));

    return {
      hidden: moved(hidden),
      key,
      names: value.names,
      secrets: secrets.map((secret) => ({
        ...secret,
        key: withoutValue(secret.key),
        places: moved(secret.places),
      })),
      text: value.text,
    };
  });
