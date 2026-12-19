import { isComposeMapping, isComposeString } from "../parsers/compose-value";
import { looksSecret, redactSecrets } from "../rules/redact-secrets";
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

// An empty result is written as a variable with an empty default. It reads
// as the same empty text, and the image rule still sees a reference that
// only works once the variable is set, as it does without the `.env`.
const emptyAs = (name: string, text: string): string =>
  text === "" ? `\${${name}:-}` : text;

// The index of the `}` that closes the `{` at `open`, as compose-go's
// `getFirstBraceClosingIndex` finds it, or -1.
// It jumps between braces, as each level of a nested default scans the
// rest of the value again.
const closingBrace = (text: string, open: number): number => {
  let depth = 0;
  let nextOpen = text.indexOf("{", open);
  let nextClose = text.indexOf("}", open);

  while (nextClose !== -1) {
    if (nextOpen !== -1 && nextOpen < nextClose) {
      depth += 1;

      // compose-go skips the character after each `{`.
      const after = nextOpen + 2;
      nextOpen = text.indexOf("{", after);

      if (nextClose < after) {
        nextClose = text.indexOf("}", after);
      }
    } else {
      depth -= 1;

      if (depth === 0) {
        return nextClose;
      }

      nextClose = text.indexOf("}", nextClose + 1);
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

  return {
    end: close + 1,
    text: resolved === undefined ? written : emptyAs(name, resolved),
  };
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
    : {
        end: dollar + 1 + name.length,
        text: emptyAs(name, asWritten(value)),
      };
};

// Each level of a nested default scans the rest of the value again, so the
// depth is capped, as the default folding the rules apply after this is. A
// default nested deeper stays as written.
const MAX_NESTING = 10;

const interpolate = (text: string, lookup: Lookup, depth = 0): string => {
  const substitute: Substitute = (part) =>
    depth < MAX_NESTING ? interpolate(part, lookup, depth + 1) : part;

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

// One Compose document takes at most this many characters of `.env` values,
// so each of its strings stays within it too. A four-character `$TAG` can
// stand for a 4,096-character value, and a few thousand references would
// otherwise build strings of many megabytes. Sixteen of the longest values,
// or thousands of image tags, still fit. Once a value does not fit, every
// later reference in the document stays as written, as it reads without
// the `.env`.
const MAX_SUBSTITUTED = 65_536;

const lookupWithin = (source: Lookup): Lookup => {
  let budget = MAX_SUBSTITUTED;
  let exhausted = false;

  return (name) => {
    const value = exhausted ? undefined : source(name);
    const fits = value !== undefined && value.length <= budget;

    if (fits) {
      budget -= value.length;
    } else if (value !== undefined) {
      exhausted = true;
    }

    return fits ? value : undefined;
  };
};

/**
 * A Compose string with each variable the `.env` file sets replaced by its
 * value, as Compose interpolates it. A variable the file does not set stays
 * as written, so its default still applies, and `$$` stays an escaped
 * dollar.
 */
export const interpolateDotEnv = (text: string, env: DotEnv): string =>
  interpolate(
    text,
    lookupWithin((name) => env.get(name))
  );

type Path = readonly (string | number)[];

const ANY = "*";

// The settings compose-go casts to a boolean after interpolation
// (loader/interpolate.go, `buildInterpolateTypeCastMapping`).
const CONTAINERS: readonly Path[] = [
  ["services", ANY],
  ["jobs", ANY],
  ["services", ANY, "pre_start", ANY],
];

const WORKLOADS: readonly Path[] = [
  ["services", ANY],
  ["jobs", ANY],
];

const under = (prefixes: readonly Path[], settings: readonly Path[]) =>
  prefixes.flatMap((prefix) =>
    settings.map((setting) => [...prefix, ...setting])
  );

const BOOLEAN_PATHS: readonly Path[] = [
  ...["external", "internal", "attachable", "enable_ipv4", "enable_ipv6"].map(
    (key) => ["networks", ANY, key]
  ),
  ...["volumes", "secrets", "configs"].map((root) => [root, ANY, "external"]),
  ...under(CONTAINERS, [
    ["init"],
    ["networks", ANY, "use_service_name_alias"],
    ["oom_kill_disable"],
    ["privileged"],
    ["read_only"],
    ["volumes", ANY, "read_only"],
    ["volumes", ANY, "volume", "nocopy"],
  ]),
  ...under(WORKLOADS, [
    ["depends_on", ANY, "required"],
    ["depends_on", ANY, "restart"],
    ["healthcheck", "disable"],
    ["stdin_open"],
    ["tty"],
  ]),
];

const isBooleanPath = (path: Path): boolean =>
  BOOLEAN_PATHS.some(
    (pattern) =>
      pattern.length === path.length &&
      pattern.every((key, index) => key === ANY || key === path[index])
  );

// compose-go's `toBoolean`.
const BOOLEAN = /^(?:true|false|y|yes|on|n|no|off)$/iu;

// Compose stops on a boolean setting whose value is not a boolean, so such
// a substitution is left as written and the setting reads as it does
// without the `.env`.
const interpolateScalar = (
  value: string,
  lookup: Lookup,
  path: Path
): string => {
  const resolved = interpolate(value, lookup);

  return isBooleanPath(path) &&
    !resolved.includes("$") &&
    !BOOLEAN.test(resolved)
    ? value
    : resolved;
};

const interpolateValue = (
  value: ComposeValue,
  lookup: Lookup,
  path: Path
): ComposeValue => {
  if (isComposeString(value)) {
    return interpolateScalar(value, lookup, path);
  }

  if (Array.isArray(value)) {
    return value.map((item: ComposeValue, index) =>
      interpolateValue(item, lookup, [...path, index])
    );
  }

  if (!isComposeMapping(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      item === undefined
        ? item
        : interpolateValue(item, lookup, [...path, key]),
    ])
  );
};

// A longer value is not substituted, so one reference cannot stand for
// megabytes. Image tags, ports, paths and switches are far shorter.
const MAX_VALUE_LENGTH = 4096;

// A secret name keeps its variable out whatever the value holds, as a
// password can look like a reference or a plain URL. Under any other name,
// a value the code frame would mask in part stays out too: a provider
// token, a URL with userinfo or a query. Such a variable reads as it does
// without the `.env`, so no rule can quote its value in any form.
const isUsable = (name: string, value: string): boolean =>
  value.length <= MAX_VALUE_LENGTH &&
  !looksSecret(name) &&
  redactSecrets(value) === value;

/**
 * How the rules read a Compose value with the `.env` file beside it: each
 * string with the variables the file sets replaced by their values, except
 * a variable with a secret name, a value that holds a credential, or a long
 * value.
 */
export const withDotEnv = (
  env: DotEnv | undefined
): ((value: ComposeValue) => ComposeValue) => {
  if (env === undefined || env.size === 0) {
    return (value) => value;
  }

  // Only the variables the file references are checked, once each.
  const checked = new Map<string, boolean>();

  const usable: Lookup = (name) => {
    const value = env.get(name);

    if (value !== undefined && !checked.has(name)) {
      checked.set(name, isUsable(name, value));
    }

    return checked.get(name) === true ? value : undefined;
  };

  return (value) => interpolateValue(value, lookupWithin(usable), []);
};
