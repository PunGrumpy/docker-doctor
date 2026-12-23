import { scanWords } from "../parsers/shell-words";
import {
  containsProviderToken,
  holdsUrlPassword,
  isLiteralSecretValue,
  isSecretKey,
} from "./secret-keywords";

interface EnvSecret {
  key: string;
  // Where the value starts and ends in the arguments.
  end: number;
  start: number;
}

// A literal value, not a `{...}` placeholder, under a key that names a secret.
const isLiteralSecretUnderKey = (key: string, value: string): boolean =>
  isSecretKey(key) && isLiteralSecretValue(value) && !value.startsWith("{");

// A token-shaped value or a URL with a literal password under any key, or a
// literal value under a key that names a secret.
const isLiteralSecret = (key: string, value: string): boolean =>
  containsProviderToken(value) ||
  holdsUrlPassword(key, value) ||
  isLiteralSecretUnderKey(key, value);

const WORD_RE = /\S+/gu;

// The `key=value` words from `from` on that hold a literal secret.
const findSecretWords = (args: string, from = 0): EnvSecret[] =>
  [...args.slice(from).matchAll(WORD_RE)].flatMap(({ 0: word, index }) => {
    const [key] = word.split("=", 1);
    const start = from + index + key.length + "=".length;
    const end = from + index + word.length;

    return key !== "" && isLiteralSecret(key, args.slice(start, end))
      ? [{ end, key, start }]
      : [];
  });

const LEGACY_FORM_RE = /^\s*(?<key>\S+)\s+(?=\S)/u;

/**
 * The secrets in the arguments of an ENV or ARG. BuildKit reads `ENV KEY value`
 * as the legacy form when the first word, unquoted, has no `=`, so a value such
 * as base64 or a URL query may still contain one. A value can also carry its own
 * secret words, as in `ENV PGCONNINFO host=db password=...`, and those name the
 * finding first.
 */
export const findEnvSecrets = (
  instruction: string,
  args: string
): EnvSecret[] => {
  const [firstWord = ""] = scanWords(args.trim(), "dockerfile").words;

  if (instruction !== "ENV" || firstWord.includes("=")) {
    return findSecretWords(args);
  }

  const lead = LEGACY_FORM_RE.exec(args);
  const key = lead?.groups?.key;

  if (lead === null || key === undefined) {
    return [];
  }

  const start = lead[0].length;
  const words = findSecretWords(args, start);
  const end = args.trimEnd().length;

  return words.length === 0 && isLiteralSecret(key, args.slice(start, end))
    ? [{ end, key, start }]
    : words;
};
