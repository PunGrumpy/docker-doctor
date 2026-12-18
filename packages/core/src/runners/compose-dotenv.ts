import { isComposeMapping, isComposeString } from "../parsers/compose-value";
import { looksSecret } from "../rules/redact-secrets";
import {
  containsProviderToken,
  isMaskedSecretValue,
  URL_USERINFO_RE,
} from "../rules/secret-keywords";
import type { ComposeValue } from "../types/index";

// Compose's variable names (compose-go template.go, `substitutionNamed`).
const NAME = /^[A-Za-z_]\w*/u;
const BRACED = /^(?<name>[A-Za-z_]\w*)(?<operator>:?[-+?])?/u;

type DotEnv = ReadonlyMap<string, string>;

// The value of a variable the `.env` file sets.
type Lookup = (name: string) => string | undefined;

// What a substitution wrote and where the text after it starts.
interface Step {
  text: string;
  end: number;
}

// The value as a Compose file writes it, so a `$` in it is not read as a
// variable again.
const asWritten = (value: string): string => value.replaceAll("$", "$$$$");

// The index of the `}` that closes the `{` at `open`, as compose-go's
// `getFirstBraceClosingIndex` finds it, or -1.
const closingBrace = (text: string, open: number): number => {
  let depth = 0;

  for (let index = open; index < text.length; index += 1) {
    const character = text.charAt(index);

    if (character === "}") {
      depth -= 1;

      if (depth === 0) {
        return index;
      }
    } else if (character === "{") {
      depth += 1;
      index += 1;
    }
  }

  return -1;
};

type Substitute = (text: string) => string;

// `${NAME<operator><word>}` with NAME set, as compose-go's substitution
// functions resolve it. `undefined` keeps it as written: Compose stops on an
// empty `:?` variable.
const resolveSet = (
  value: string,
  operator: string | undefined,
  word: string,
  substitute: Substitute
): string | undefined => {
  switch (operator ?? "") {
    case ":-": {
      return value === "" ? substitute(word) : asWritten(value);
    }

    case ":?": {
      return value === "" ? undefined : asWritten(value);
    }

    case ":+": {
      return value === "" ? "" : substitute(word);
    }

    case "+": {
      return substitute(word);
    }

    default: {
      return asWritten(value);
    }
  }
};

const bracedStep = (
  text: string,
  dollar: number,
  lookup: Lookup,
  substitute: Substitute
): Step => {
  const close = closingBrace(text, dollar + 1);

  // An unclosed `${` stops Compose, so the rest stays as written.
  if (close === -1) {
    return { end: text.length, text: text.slice(dollar) };
  }

  const body = text.slice(dollar + 2, close);
  const match = BRACED.exec(body);
  const word = body.slice(match?.[0].length ?? 0);
  const name = match?.groups?.name;
  const operator = match?.groups?.operator;
  const value = name === undefined ? undefined : lookup(name);
  const written = text.slice(dollar, close + 1);

  if (name === undefined || (operator === undefined && word !== "")) {
    return { end: close + 1, text: written };
  }

  const resolved =
    value === undefined
      ? `\${${name}${operator ?? ""}${substitute(word)}}`
      : resolveSet(value, operator, word, substitute);

  return { end: close + 1, text: resolved ?? written };
};

const stepAt = (
  text: string,
  dollar: number,
  lookup: Lookup,
  substitute: Substitute
): Step => {
  const next = text.charAt(dollar + 1);

  if (next === "$") {
    return { end: dollar + 2, text: "$$" };
  }

  if (next === "{") {
    return bracedStep(text, dollar, lookup, substitute);
  }

  const name = NAME.exec(text.slice(dollar + 1))?.[0];
  const value = name === undefined ? undefined : lookup(name);

  return name === undefined || value === undefined
    ? { end: dollar + 1, text: "$" }
    : { end: dollar + 1 + name.length, text: asWritten(value) };
};

const interpolate = (text: string, lookup: Lookup): string => {
  const substitute: Substitute = (part) => interpolate(part, lookup);
  let result = "";
  let index = 0;

  for (
    let dollar = text.indexOf("$");
    dollar !== -1;
    dollar = text.indexOf("$", index)
  ) {
    const step = stepAt(text, dollar, lookup, substitute);
    result += text.slice(index, dollar) + step.text;
    index = step.end;
  }

  return result + text.slice(index);
};

/**
 * A Compose string with each variable the `.env` file sets replaced by its
 * value, as Compose interpolates it. A variable the file does not set stays
 * as written, so its default still applies, and `$$` stays an escaped
 * dollar.
 */
export const interpolateDotEnv = (text: string, env: DotEnv): string =>
  interpolate(text, (name) => env.get(name));

const interpolateValue = (
  value: ComposeValue,
  lookup: Lookup
): ComposeValue => {
  if (isComposeString(value)) {
    return interpolate(value, lookup);
  }

  if (Array.isArray(value)) {
    return value.map((item: ComposeValue) => interpolateValue(item, lookup));
  }

  if (!isComposeMapping(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      item === undefined ? item : interpolateValue(item, lookup),
    ])
  );
};

// A variable whose name or value looks secret is never substituted, so no
// rule can quote its value in any form. It reads as it does without the
// `.env`.
const looksSecretVariable = (name: string, value: string): boolean =>
  (looksSecret(name) && isMaskedSecretValue(value)) ||
  containsProviderToken(value) ||
  value.search(URL_USERINFO_RE) !== -1;

/**
 * How the rules read a Compose value with the `.env` file beside it: each
 * string with the variables the file sets replaced by their values, except
 * a variable whose name or value looks secret.
 */
export const withDotEnv = (
  env: DotEnv | undefined
): ((value: ComposeValue) => ComposeValue) => {
  const usable = new Map(
    [...(env ?? [])].filter(
      ([name, value]) => !looksSecretVariable(name, value)
    )
  );

  if (usable.size === 0) {
    return (value) => value;
  }

  return (value) => interpolateValue(value, (name) => usable.get(name));
};
