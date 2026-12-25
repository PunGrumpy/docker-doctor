import { findMatches } from "../text";
import type { SecretPlace } from "./secret-keywords";
import {
  isFilePointer,
  isLiteralPassword,
  isLiteralSecret,
} from "./secret-keywords";

// The names of a secret in a connection string, a query or a JSON object. `auth` is not
// one: `authSource=admin` and `auth=basic` are settings.
const PAIR_NAME_RES: readonly RegExp[] = [
  /passw(?:or)?d$/iu,
  /(?:^|[_.-])(?:pass|pwd|secret|token)$/iu,
  /(?:access|api|auth|refresh)_?token$/iu,
  /client_?secret$/iu,
  /(?:account|api|sharedaccess|secret)[_-]?key$/iu,
];

const isPairName = (name: string): boolean =>
  PAIR_NAME_RES.some((regex) => regex.test(name));

const PAIR_RE = /(?<before>^|[\s;&?,"'])(?<name>[\w.-]{1,64})=/gu;

// Where the value of a pair ends, by the character in front of its name. A password in
// `Server=db;Password=a b&c;` may hold a blank, and one in a query may not.
const PAIR_ENDS = new Map([
  [";", /[;"']/gu],
  ["&", /[&\s"']/gu],
  ["?", /[&\s"']/gu],
  [",", /[,\s"']/gu],
]);

const WORD_END_RE = /[;\s"']/gu;

// What a shell puts in, a number of one digit as in `pass=2`, or a mask.
const NO_SECRET_RE = /^(?:\$\{?\w+\}?$|\$\(|`|\d$|[*x]+$|\.+$)/iu;

const CAPITALS_RE = /^[A-Z_]+$/u;

// `?token=TOKEN` in a help text names the place of a token.
const isOwnName = (name: string, value: string): boolean =>
  CAPITALS_RE.test(value) && name.toUpperCase().endsWith(value);

const NEXT_PAIR_RE = /,[\w.-]{1,64}=/u;

// The value without the pairs behind it, as in `token=,region=eu`.
const firstValue = (text: string): string => {
  const end = text.search(NEXT_PAIR_RE);

  return end === -1 ? text : text.slice(0, end);
};

const isPairSecret = (name: string, text: string): boolean => {
  const value = firstValue(text);

  return (
    !(NO_SECRET_RE.test(value) || isOwnName(name, value)) &&
    isLiteralSecret(value) &&
    isLiteralPassword(value)
  );
};

const endOfValue = (ends: RegExp, text: string, from: number): number => {
  ends.lastIndex = from;

  return ends.exec(text)?.index ?? text.length;
};

const findPairs = (text: string): SecretPlace[] => {
  const places: SecretPlace[] = [];
  let readTo = 0;

  for (const { 0: pair, groups, index } of findMatches(text, PAIR_RE)) {
    const { before = "", name = "" } = groups ?? {};
    const from = index + pair.length;

    // A pair inside the value of another one is a part of it.
    if (from > readTo && isPairName(name)) {
      const quote = text[from] === '"' || text[from] === "'" ? text[from] : "";
      const start = from + quote.length;
      const close = quote === "" ? -1 : text.indexOf(quote, start);

      const end =
        close === -1
          ? endOfValue(PAIR_ENDS.get(before) ?? WORD_END_RE, text, start)
          : close;

      readTo = end;

      if (isPairSecret(name, text.slice(start, end))) {
        places.push({ end, start });
      }
    }
  }

  return places;
};

const JSON_PAIR_RE =
  /"(?<name>[\w.-]{1,64})"\s{0,9}:\s{0,9}"(?<value>[^"\\]*(?:\\.[^"\\]*)*)"/gu;

const findJsonPairs = (text: string): SecretPlace[] =>
  findMatches(text, JSON_PAIR_RE).flatMap(({ 0: pair, groups, index }) => {
    const { name = "", value = "" } = groups ?? {};
    const end = index + pair.length - 1;

    return isPairName(name) && isPairSecret(name, value)
      ? [{ end, start: end - value.length }]
      : [];
  });

const AUTHORIZATION_RE =
  /authorization["']?\s{0,9}[:=]\s{0,9}["']?(?:basic|bearer|token)\s{1,9}(?<value>[^\s"',;]+)/giu;

const findAuthorizations = (text: string): SecretPlace[] =>
  findMatches(text, AUTHORIZATION_RE).flatMap(({ 0: match, groups, index }) => {
    const { value = "" } = groups ?? {};
    const end = index + match.length;

    return isPairSecret("token", value)
      ? [{ end, start: end - value.length }]
      : [];
  });

// The network and the address, and the slash in front of the name of the database.
// Without one of the usual networks, only the brackets and that slash tell them from a
// pattern such as `*.@(js|ts)`.
const GO_ADDRESS_RE =
  /@(?:(?:cloudsql|tcp[46]?|unix)[(/]|(?:[^\s@/()|]*\([^()@|]*\))?\/)/gu;

const USER_RE = /^[^\s:/@]+:(?!\/\/)/u;

// The user of the next string in a list of them.
const NEXT_USER_RE = /[\s,;|][^\s,:;/@|]+:(?!\/\/)/gu;

// Where the password of each string starts and ends, up to the last address of it.
const findGoPasswords = (text: string, first: number): SecretPlace[] => {
  const places: SecretPlace[] = [];
  let start = first;
  let end = first;

  for (const { index } of findMatches(text, GO_ADDRESS_RE)) {
    const user = findMatches(text.slice(end, index), NEXT_USER_RE).at(-1);

    if (user !== undefined && end > start) {
      places.push({ end, start });
      start = end + user.index + user[0].length;
    }

    end = index;
  }

  return [...places, { end, start }];
};

// `app:hunter2@tcp(db:3306)/app`, as the MySQL driver of Go takes it. The address and
// the network in front of it may be left out, as in `app:hunter2@/app`. The password may
// hold an `@/` or a comma as well, so what looks like a list can be one long password.
// The driver ends it at the last `@` in front of the last slash, and all up to there
// counts as secret.
const findGoSecret = (text: string): SecretPlace[] => {
  const start = USER_RE.exec(text)?.[0].length;

  if (start === undefined) {
    return [];
  }

  const places = findGoPasswords(text, start);

  const isSecret = places.some((place) =>
    isLiteralPassword(text.slice(place.start, place.end))
  );

  const end = Math.max(
    places.at(-1)?.end ?? start,
    text.lastIndexOf("@", text.lastIndexOf("/"))
  );

  return isSecret ? [{ end, start }] : [];
};

/**
 * The secrets that a value holds under names of its own, whatever the key of the
 * variable is: in a connection string (`Server=db;Password=...`), a query
 * (`?token=...`), a JSON object, or an authorization header.
 */
export const findConnectionSecrets = (
  key: string,
  text: string
): SecretPlace[] =>
  isFilePointer(key)
    ? []
    : [
        ...findPairs(text),
        ...findJsonPairs(text),
        ...findAuthorizations(text),
        ...findGoSecret(text),
      ];
