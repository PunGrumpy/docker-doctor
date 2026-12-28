import { findMatches } from "../text";
import type { SecretPlace } from "./secret-keywords";
import {
  hasLiteralText,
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

/** Whether a name in a connection string stands for a secret. */
export const isPairName = (name: string): boolean =>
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

const QUOTE_RE = /["']/u;

// More than SQL Server takes for a password in braces.
const MAX_BRACED = 256;

// What a shell puts in, a number of one digit as in `pass=2`, or a mask.
const NO_SECRET_RE = /^(?:\$\{?\w+\}?$|\$\(|`|\d$|x+$)/iu;

const CAPITALS_RE = /^[A-Z_]+$/u;

const LABEL_RE = /^[A-Z][a-z]+$/u;

// `?token=TOKEN` in a help text names the place of a token, and `"token":"Token"` in a
// translation gives it a label.
const isOwnName = (name: string, value: string): boolean =>
  (CAPITALS_RE.test(value) && name.toUpperCase().endsWith(value)) ||
  (LABEL_RE.test(value) && name === value.toLowerCase());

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
    [hasLiteralText, isLiteralSecret, isLiteralPassword].every((holds) =>
      holds(value)
    )
  );
};

const endOfValue = (ends: RegExp, text: string, from: number): number => {
  ends.lastIndex = from;

  return ends.exec(text)?.index ?? text.length;
};

// A closing character that counts twice is a part of the value, unless none follows it.
const closeOf = (text: string, from: number, character: string): number => {
  let close = text.indexOf(character, from);

  while (close !== -1 && text[close + 1] === character) {
    const next = text.indexOf(character, close + 2);

    if (next === -1) {
      return close;
    }

    close = next;
  }

  return close;
};

const BRACE_RE = /\{(?!["{])/uy;

// ODBC takes a password with a `;` in braces, `Pwd={a;b}`. `{{ .Password }}` is a slot of
// a template, and `{"id"` starts a JSON object.
const endOfBraces = (text: string, from: number): number => {
  BRACE_RE.lastIndex = from;

  return BRACE_RE.test(text)
    ? from + closeOf(text.slice(from, from + MAX_BRACED), 1, "}") + 1
    : from;
};

interface PairValue extends SecretPlace {
  /** Where the value ends when its braces mean nothing. */
  plainEnd: number;
}

const readValue = (text: string, from: number, ends: RegExp): PairValue => {
  if (QUOTE_RE.test(text.charAt(from))) {
    const start = from + 1;
    const close = closeOf(text, start, text[from]);
    const end = close === -1 ? endOfValue(ends, text, start) : close;

    return { end, plainEnd: end, start };
  }

  const plainEnd = endOfValue(ends, text, from);
  const braces = endOfBraces(text, from);

  return {
    end: braces > plainEnd ? endOfValue(ends, text, braces) : plainEnd,
    plainEnd,
    start: from,
  };
};

/** The secrets of a text that stand behind a name, as in `Server=db;Password=...`. */
export const findPairs = (text: string): SecretPlace[] => {
  const places: SecretPlace[] = [];
  let readTo = 0;

  for (const { 0: pair, groups, index } of findMatches(text, PAIR_RE)) {
    const { before = "", name = "" } = groups ?? {};
    const from = index + pair.length;

    // A pair inside the value of another one is a part of it.
    if (from > readTo && isPairName(name)) {
      const ends = PAIR_ENDS.get(before) ?? WORD_END_RE;
      const { end, plainEnd, start } = readValue(text, from, ends);

      // The whole of `{hunter2;${SUFFIX}}` looks like a label in front of a variable.
      const isSecret = [plainEnd, end].some((to) =>
        isPairSecret(name, text.slice(start, to))
      );

      readTo = isSecret ? end : plainEnd;

      if (isSecret) {
        places.push({ end, start });
      }
    }
  }

  return places;
};

const JSON_NAME_RE = /"(?<name>[\w.-]{1,64})"\s{0,9}:\s{0,9}"/gu;

const JSON_STOP_RE = /["\\]/gu;

// The quote that closes a JSON text. One regular expression for the whole text runs out
// of stack on a long value full of escapes.
const endOfJsonText = (text: string, from: number): number => {
  let at = from;

  while (at < text.length) {
    JSON_STOP_RE.lastIndex = at;
    const stop = JSON_STOP_RE.exec(text);

    if (stop === null) {
      return -1;
    }

    if (stop[0] === '"') {
      return stop.index;
    }

    at = stop.index + 2;
  }

  return -1;
};

const findJsonPairs = (text: string): SecretPlace[] => {
  const places: SecretPlace[] = [];
  let readTo = 0;

  for (const { 0: opening, groups, index } of findMatches(text, JSON_NAME_RE)) {
    const { name = "" } = groups ?? {};
    const start = index + opening.length;

    if (index >= readTo && isPairName(name)) {
      const end = endOfJsonText(text, start);

      if (end !== -1 && isPairSecret(name, text.slice(start, end))) {
        places.push({ end, start });
      }

      readTo = end === -1 ? text.length : end + 1;
    }
  }

  return places;
};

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

const GO_ADDRESS_RE =
  /@(?<network>[^\s@/()|]*)(?<address>\([^()@|]*\))?(?<slash>\/)?/gu;

const USUAL_NETWORK_RE = /^(?:cloudsql(?:-mysql)?|tcp[46]?|unix)$/u;

const NO_PASSWORD_END_RE = /[\s,/:;]/u;

interface GoAddress {
  end: number;
  hasUsualNetwork: boolean;
  start: number;
}

// The network and the address, up to the name of the database. A usual network needs
// nothing else. Any other one, as in `app:pw@custom(db)/app`, and the short `app:pw@/app`
// need the slash, and none of `/`, `:`, `,`, `;` and a blank in front of them, since
// `src/@types(old)/x` is a path and `src:./src,@/lib:./lib` is a list of aliases.
const findGoAddresses = (text: string): GoAddress[] =>
  findMatches(text, GO_ADDRESS_RE).flatMap(({ 0: match, groups, index }) => {
    const { address, network = "", slash } = groups ?? {};
    const end = index + match.length;

    const hasUsualNetwork =
      USUAL_NETWORK_RE.test(network) &&
      (match.length > network.length + 1 || text[end] === "(");

    const isOther =
      slash !== undefined &&
      (address !== undefined || network === "") &&
      !NO_PASSWORD_END_RE.test(text.charAt(index - 1));

    return hasUsualNetwork || isOther
      ? [{ end, hasUsualNetwork, start: index }]
      : [];
  });

// `jdbc:oracle:thin:@/db` names a protocol and no user.
const USER_RE = /(?:^|[\s,;|])(?!jdbc:)[^\s,:;/@|]+:(?!\/\/)/gu;

const BLANK_OR_QUOTE_RE = /[\s"']/u;

const NEXT_STRING_RE = /[\s,;|]/u;

interface GoPassword extends SecretPlace {
  hasUsualNetwork: boolean;
}

// The password of each connection string in a list. What stands in front of an address
// without a user is a part of the password before it, which may hold an `@/` of its own.
// Behind an empty password or a usual network, a comma starts the next string instead:
// `root:@tcp(a)/app,ro@tcp(b)/app`.
const findGoPasswords = (text: string): GoPassword[] => {
  const addresses = findGoAddresses(text);
  const users = addresses.length === 0 ? [] : findMatches(text, USER_RE);
  const passwords: GoPassword[] = [];
  let next = 0;
  let readTo = 0;

  for (const address of addresses) {
    while (next < users.length && users[next].index < readTo) {
      next += 1;
    }

    const { hasUsualNetwork, start: end } = address;
    const user = users.at(next);
    const start = user === undefined ? end + 1 : user.index + user[0].length;
    const last = passwords.at(-1);

    if (start <= end) {
      passwords.push({ end, hasUsualNetwork, start });
    } else if (
      last !== undefined &&
      !(
        (last.end === last.start || last.hasUsualNetwork) &&
        NEXT_STRING_RE.test(text.slice(readTo, end))
      )
    ) {
      last.end = end;
      last.hasUsualNetwork = hasUsualNetwork;
    }

    readTo = address.end;
  }

  return passwords;
};

// `app:hunter2@tcp(db:3306)/app`, as the MySQL driver of Go takes it, or a list of them.
// What looks like a list can be one long password, as the driver ends it at the last `@`
// in front of the last slash. So one secret in it hides all from the first password up
// to the last `@`.
const findGoSecret = (text: string): SecretPlace[] => {
  const passwords = findGoPasswords(text);

  const isSecret = passwords.some(({ end, hasUsualNetwork, start }) => {
    const password = text.slice(start, end);

    return (
      (hasUsualNetwork ||
        (hasLiteralText(password) && !BLANK_OR_QUOTE_RE.test(password))) &&
      isLiteralPassword(password)
    );
  });

  return isSecret
    ? [{ end: text.lastIndexOf("@"), start: passwords[0].start }]
    : [];
};

const ORACLE_USER_RE = /jdbc:oracle:[a-z\d]{1,9}:[^\s/:@]{1,128}\//giu;

// Up to the first `@`. A blank needs quotes, which a Dockerfile takes out, so without
// them the `//` of the address has to follow.
const ORACLE_PASSWORD_RE = /^(?:"[^"]*"|[^\s@]*|[^"'@\n]*(?=@\/\/))(?=@)/u;

const NEXT_QUOTE_RE = /(?<!\\)["']|$/u;
const NEXT_BLANK_RE = /\s|$/u;

// Where the address of the database starts. The password may hold an `@` too.
const startOfAddress = (text: string): number => {
  const rest = text.slice(0, text.search(NEXT_QUOTE_RE));

  return Math.max(
    rest.slice(0, rest.search(NEXT_BLANK_RE)).lastIndexOf("@"),
    rest.lastIndexOf("@//")
  );
};

// `jdbc:oracle:thin:app/hunter2@//db:1521/app`.
const findOracleSecrets = (text: string): SecretPlace[] => {
  const users = [...findMatches(text, ORACLE_USER_RE)];

  return users.flatMap(({ 0: user, index }, at) => {
    const start = index + user.length;
    const rest = text.slice(start, users[at + 1]?.index);
    const password = ORACLE_PASSWORD_RE.exec(rest)?.[0] ?? "";
    const end = password.length + startOfAddress(rest.slice(password.length));

    return isLiteralPassword(password.replaceAll('"', ""))
      ? [{ end: start + end, start }]
      : [];
  });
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
        ...findOracleSecrets(text),
      ];
