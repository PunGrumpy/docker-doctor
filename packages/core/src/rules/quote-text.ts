import { findQuotedCommands } from "../parsers/quoted-commands";
import {
  findCommandStringEnd,
  findShellStrings,
} from "../parsers/shell-strings";
import { findMatches, includesText, TextMemo } from "../text";
import { isPairName } from "./connection-secrets";
import { MARK_SIGN, markHidden, MEMO_LIMIT } from "./finding-identity";
import {
  findInstructionSecrets,
  findNamedValues,
  findSecretsAcross,
  findSettingValues,
  findTextSecrets,
  hideSpans,
  looksSecret,
  maskSpans,
  REDACTED,
} from "./redact-secrets";
import type { Span } from "./redact-secrets";
import { isMixed } from "./secret-keywords";

// Controls and format characters (zero-width, bidi, tag characters) that are no
// blanks. One of them can split the name in front of a secret, or part it from the
// word before it. The four signs below count too, so no text can hold one.
const HIDDEN_CHARS_RE =
  /(?:(?!\s)[\p{Cc}\p{Cf}\u{E0000}-\u{E007F}\uE000-\uE003])+/gu;

export const withoutHiddenCharacters = (text: string): string =>
  text.replaceAll(HIDDEN_CHARS_RE, "");

// They stand for a mask, a variable, hidden characters and a variable in small letters
// in a text that is judged.
const MASK = "\uE000";
const VARIABLE = "\uE001";
const GAP = "\uE002";
const LOWER_VARIABLE = "\uE003";

// `$NPM_TOKEN` names a secret that is not in the file. `$kR4t9` can be one that is.
const REFERENCE_RE = /\$(?:[A-Z_][A-Z\d_]*(?!\w)|\{[A-Z_][A-Z\d_]*\})/gu;

// Behind the name of a secret, `$qwerty` can be one too.
const LOWER_REFERENCE_RE = /\$(?:[a-z_]+(?!\w)|\{[a-z_]+\})/gu;

const WORD_RE = /[\w.-]+/gu;

// Names that the patterns for keys leave out, because a key is seldom one.
const OTHER_NAME_RE = /^(?:authorization|bearer|masterauth|requirepass)$/iu;

// What can follow a name without being its value.
const HARMLESS_RES: readonly RegExp[] = [
  /[\s"'`=:,;()[\]{}<>]*(?:(?:basic|bearer|token)\s*)?$/iuy,
  // The rest of a path.
  /["'`)\]}>]{0,3}\//uy,
  // The tag of an image such as `auth:1.2`.
  /:(?:latest|v?\d{1,2}(?:\.\d{1,3}){0,3})(?=$|@sha256:)/uy,
  // The name goes on behind a hidden character.
  /\uE002/uy,
];

// A variable, or what is hidden already. A password can have a blank or any sign in it,
// so what stands behind a mask can be the rest of one.
const HARMLESS_IN_TEXT_RES: readonly RegExp[] = [
  ...HARMLESS_RES,
  /["']?\s{0,9}[=:,]?\s{0,9}["']?(?:(?:basic|bearer|token)\s{1,9})?[\uE000\uE001][\s"'`,;)\]}>]*$/iuy,
];

// The shell says where a value ends, so more words can follow it.
const HARMLESS_IN_COMMAND_RES: readonly RegExp[] = [
  ...HARMLESS_RES,
  /["']?\s{0,9}[=:,]?\s{0,9}["']?(?:(?:basic|bearer|token)\s{1,9})?[\uE000\uE001]/iuy,
  // The end of a command, as in `echo "$A" | chpasswd && ls`.
  /["'`]{0,2}\)|[\s"'`)]*(?:&&|\|\||[;|])(?=\s)/uy,
];

// A mask ends where a word can end. More text right behind it can be the rest of the
// secret.
const OPEN_MASK_RE = /\uE000(?![\s"'`;&|)\]}<>/@:?.]|,(?:\s|$)|\\["'`]|$)/u;

const PAIR_SIGN_RE = /["']?\s{0,9}[=:]/uy;

const matchesAt = (regex: RegExp, text: string, at: number): boolean => {
  regex.lastIndex = at;

  return regex.test(text);
};

const isNameAt = (text: string, name: string, end: number): boolean =>
  looksSecret(name) ||
  OTHER_NAME_RE.test(name) ||
  (isPairName(name) && matchesAt(PAIR_SIGN_RE, text, end));

const holdsNamedText = (text: string, harmless: readonly RegExp[]): boolean => {
  for (const { 0: name, index } of text.matchAll(WORD_RE)) {
    const end = index + name.length;

    if (
      isNameAt(text, name, end) &&
      !harmless.some((regex) => matchesAt(regex, text, end))
    ) {
      return true;
    }
  }

  return false;
};

const holdsOpenName = (text: string): boolean =>
  holdsNamedText(text, HARMLESS_IN_TEXT_RES);

const LONG_WORD_RE = /(?<![A-Za-z\d]|sha256:)[A-Za-z\d]{16,}/gu;

const SHORT_WORD_RE = /[A-Za-z\d]{6,}/gu;

// Behind a mask, a shorter word can be the rest of a secret with a blank or a sign in it.
const holdsRandomWord = (text: string): boolean => {
  const mask = text.indexOf(MASK);
  const rest = mask === -1 ? "" : text.slice(mask);

  return [
    ...(text.match(LONG_WORD_RE) ?? []),
    ...(rest.match(SHORT_WORD_RE) ?? []),
  ].some(isMixed);
};

const WORD_BREAK_RE = /[\s"'`]+/u;
const DIGEST_RE = /@sha256:[\da-f]{64}$/u;

const PLAIN_ADDRESS_RES: readonly RegExp[] = [
  // `@scope/name@1.2` and `me@example.com`
  /^@?[\w./\uE000\uE001-]+(?:@[\^~]?[\w.\uE000\uE001-]+)?$/u,
  // `git@github.com:me/app.git`
  /^(?:(?:git\+)?ssh:\/\/)?git@[\w.-]+[:/][\w./-]+$/u,
  // `postgres://$USER:$PASSWORD@db:5432/app`
  /^[a-z][a-z\d+.-]*:\/\/(?:\w*:)?[\uE000\uE001]@[\w.\uE001-]+(?::[\d\uE001]+)?(?:[/?][^@]*)?$/iu,
  /^[a-z][a-z\d+.-]*:\/\/\uE001:[\uE000\uE001]@[\w.\uE001-]+(?::[\d\uE001]+)?(?:[/?][^@]*)?$/iu,
];

// `app:<value>@tcp(db)/app` and its like, and a password with a sign that ends the user
// of a URL.
const holdsAddress = (text: string): boolean =>
  text.split(WORD_BREAK_RE).some((word) => {
    const address = word.replace(DIGEST_RE, "");

    return (
      address.includes("@") &&
      !PLAIN_ADDRESS_RES.some((regex) => regex.test(address))
    );
  });

// A host in front of a colon has a port behind it.
const URL_PASSWORD_RE =
  /:\/\/[^\s/[\]]*:(?!(?:\d{1,5}|[\uE000\uE001])(?:[/?#@\s"'`)]|$))/u;

// A blank does not end the user of a URL to the person who wrote it.
const LOOSE_USER_RE = /:\/\/[^/\s]*\s[^/\n]*@/u;

const PASSWORD_COMMAND_RE =
  /\bidentified\s{1,9}by\s|\buser(?:add|mod)\b[^\n;&|]{0,200}\s-p/iu;

const PRINT_START_RE = /\b(?:echo|printf)(?:\s+(?:-\w+|["']?%s\S*))?\s+/gu;

const ONE_WORD_RE = /(?:"[^"\n]*"|'[^'\n]*'|[^\s|"'])+\s*\|/uy;
const NO_VALUE_RE = /["']?[\uE000\uE001]["']?\s/uy;

// `echo <value> | docker login --password-stdin`
const holdsPipedPassword = (text: string): boolean =>
  text.includes("-stdin") &&
  [...text.matchAll(PRINT_START_RE)].some(({ 0: print, index }) => {
    const start = index + print.length;

    return (
      matchesAt(ONE_WORD_RE, text, start) &&
      !matchesAt(NO_VALUE_RE, text, start)
    );
  });

const PRINT_RE = /\b(?:echo|printf)\b|<<</u;
const COMMAND_END_RE = /[;|\n]|&&/u;

const ACCOUNT_RE = /[\w.-]:(?!["'\\]*[\uE000\uE001]["'\\]*(?:[\s)`]|$))/u;

// `echo root:<value> | chpasswd`
const holdsAccount = (text: string): boolean =>
  text.includes("chpasswd") &&
  text
    .split(COMMAND_END_RE)
    .some((command) => PRINT_RE.test(command) && ACCOUNT_RE.test(command));

const SIGNS: readonly ((text: string) => boolean)[] = [
  holdsRandomWord,
  holdsAddress,
  holdsAccount,
  holdsPipedPassword,
  (text) => OPEN_MASK_RE.test(text),
  (text) => URL_PASSWORD_RE.test(text),
  (text) => LOOSE_USER_RE.test(text),
  (text) => PASSWORD_COMMAND_RE.test(text),
];

const withSigns = (text: string): string =>
  text
    .replaceAll(REDACTED, MASK)
    .replaceAll(REFERENCE_RE, VARIABLE)
    .replaceAll(LOWER_REFERENCE_RE, LOWER_VARIABLE);

// Whether a text may hold a secret that no finder found.
const isUnsure = (
  text: string,
  isNamed: (text: string) => boolean
): boolean => {
  const bare = withSigns(text);
  const plain = bare.replaceAll(LOWER_VARIABLE, VARIABLE);

  return isNamed(bare) || SIGNS.some((hasSign) => hasSign(plain));
};

const URL_START_RE = /:\/\/[^/?#\s@]*[?#]/gu;

// `https://two?<value>@host`: a sign in a password starts the query, and what is hidden
// from there on takes the `@` with it.
const holdsCutUser = (text: string): boolean =>
  text.split(WORD_BREAK_RE).some((word) => {
    const at = word.lastIndexOf("@");

    return [...word.matchAll(URL_START_RE)].some(({ index }) => index < at);
  });

const QUERY_NAME_RE = /[?&](?<name>[\w.-]+)=/gu;
const QUERY_MASK_RE = /(?<=[?&])\*{3}/gu;

// The mask of `?token=<value>` takes the name with it, and the name says that what
// follows can be the rest of the value.
const nameQueries = (masked: string, text: string): string =>
  findMatches(withoutHiddenCharacters(text), QUERY_NAME_RE).some(({ groups }) =>
    looksSecret(groups?.name ?? "")
  )
    ? masked.replaceAll(QUERY_MASK_RE, `token${REDACTED}`)
    : masked;

// A hidden character can split a name, or part it from the word before it.
const readingsOf = (text: string): string[] => [
  ...new Set(["", GAP].map((gap) => text.replaceAll(HIDDEN_CHARS_RE, gap))),
];

type FindSecrets = (text: string) => Span[];

// The one place that decides what a text of the scanned file may show. It hides what
// the finder names, and the whole text when what is left may still hold a secret.
const show = (
  text: string,
  find: FindSecrets,
  isNamed = holdsOpenName
): string => {
  const masked = maskSpans(text, find(text));

  const readings = readingsOf(nameQueries(masked, text));

  return text.includes(MARK_SIGN) ||
    holdsCutUser(text) ||
    readings.some((reading) => isUnsure(reading, isNamed))
    ? REDACTED
    : masked;
};

// What a text holds when it is read without its hidden characters.
const findSplitSecrets: FindSecrets = (text) =>
  withoutHiddenCharacters(text) === text
    ? []
    : findSecretsAcross(text, HIDDEN_CHARS_RE);

const findSecrets: FindSecrets = (text) => [
  ...findTextSecrets(text),
  ...findSplitSecrets(text),
];

// A list entry cut at a colon is a key to YAML: `API_TOKEN=two words`.
const findEntrySecrets: FindSecrets = (text) => [
  ...findSecrets(text),
  ...findNamedValues(text),
];

// One short word with no sign in it.
const WHOLE_WORD_RE = /^[\w./-]+$/u;
const LONG_RUN_RE = /[A-Za-z\d]{16}/u;

const isPlainWord = (text: string): boolean =>
  WHOLE_WORD_RE.test(text) && !LONG_RUN_RE.test(text);

const showEntry = (text: string): string => show(text, findEntrySecrets);

// Many rules quote the same name.
const masks = new TextMemo<string>(MEMO_LIMIT);

const mask = (text: string): string =>
  isPlainWord(text) ? text : masks.get(text, showEntry);

/**
 * A text of the scanned file as a message or a hint may show it. These leave the
 * machine in the JSON report, a pull request comment or a prompt, so each text goes
 * through here, or through one of the functions below. Behind a text that is hidden
 * stands a mark, which `createDiagnostic` takes out.
 */
export const showText = (text: string): string => markHidden(mask(text), text);

/** The same in quotes. */
export const quoteText = (text: string): string => `'${showText(text)}'`;

const quoteIf = (isShown: boolean, text: string): string =>
  isShown ? quoteText(text) : `'${markHidden(REDACTED, text)}'`;

// A part of a text has lost what stood in front of it, so it shows no more than that
// text shows of it.
const isShownIn = (whole: string, part: string): boolean =>
  whole === part || includesText(mask(whole), mask(part));

/** The same for a part of a text, as `text` says it, such as one word of `FROM`. */
export const quotePart = (part: string, whole: string, text = part): string =>
  quoteIf(isShownIn(whole, part), text);

const isPlain = (text: string): boolean => mask(text) === text;

const OPEN_SETTING_RE = /[=:]$/u;
const ABSOLUTE_RE = /^\/(?!\/)/u;

/**
 * The same for a text that a colon parts from the one in front of it, such as the target
 * of a mount. The colon can also belong to a password: `/API_TOKEN=://<value>`.
 */
export const quoteBehind = (before: string, text: string): string => {
  const isApart = ABSOLUTE_RE.test(text) && !OPEN_SETTING_RE.test(before);

  return quoteIf(
    isPlain(before) && (isApart || isShownIn(`${before}:${text}`, text)),
    text
  );
};

const NAME_RE = /[\w.-]+/gu;

const namesSecret = (written: string): boolean =>
  (written.match(NAME_RE) ?? []).some(looksSecret);

interface Place {
  /** The keys of the file that the text stands under. */
  keys?: readonly (number | string)[];
  /** What the resolved text is in a build with its secrets masked, if there is one. */
  masked?: () => string | undefined;
  /** What the written text is a part of. */
  whole?: string;
}

/**
 * The same for what a text with variables stands for. The value of a variable has lost
 * the name in front of it, so the text as it is written decides too.
 */
export const quoteResolved = (
  written: string,
  resolved: string,
  { masked = () => resolved, whole = written }: Place = {}
): string =>
  quoteIf(
    isShownIn(whole, written) &&
      isPlain(written) &&
      !namesSecret(written) &&
      masked() === resolved,
    resolved
  );

const isSecretName = (name: string): boolean =>
  looksSecret(name) || OTHER_NAME_RE.test(name) || isPairName(name);

const PLAIN_VARIABLE_RE =
  /\$(?:(?<bare>[A-Z_][A-Z\d_]*)(?!\w)|\{(?<name>[A-Z_][A-Z\d_]*)(?::?-(?<word>[\w./:-]*))?\})/gu;

const IMAGE_NAME_RE =
  /^(?<path>[a-z\d][a-z\d._/-]*)(?::\d{1,5}(?<rest>\/[a-z\d._/-]+))?(?::latest)?$/u;

const PART_BREAK_RE = /[._/-]+/u;
const TAG_RE = /:[^/:]*$/u;
const LATEST_RE = /:latest$/u;

// A longer part, or one that mixes more letters and digits than `oauth2`, can be a token.
const IMAGE_PART_RE = /^(?:[a-z]{0,20}|\d{1,3}|(?!\d+$)[a-z\d]{1,6})$/u;

// `acme/auth/$X` says that the value of the variable can belong to `auth`.
const hasVariableBehindName = (text: string): boolean => {
  const path = text.replaceAll(PLAIN_VARIABLE_RE, "$").replace(TAG_RE, "");

  const name = findMatches(path, WORD_RE).find(({ 0: word }) =>
    isSecretName(word)
  );

  return name !== undefined && path.includes("$", name.index);
};

// With each variable at its default, or at `latest` as the tag that a finding is about.
const withDefaults = (text: string): string =>
  text.replaceAll(
    PLAIN_VARIABLE_RE,
    (_variable, _bare, _name, word?: string) => word ?? "latest"
  );

/**
 * Whether a text is nothing but the name of an image, where a word such as `auth` is a
 * part of the name. A tag other than `latest` could be the value of that word.
 */
const isImageName = (text: string): boolean => {
  const variables = findMatches(text, PLAIN_VARIABLE_RE);

  if (
    variables.some(({ groups }) =>
      isSecretName(groups?.bare ?? groups?.name ?? "")
    ) ||
    hasVariableBehindName(text)
  ) {
    return false;
  }

  const image = withDefaults(text);

  const { path = "", rest = "" } = IMAGE_NAME_RE.exec(image)?.groups ?? {};

  return (
    path !== "" &&
    `${path}${rest}`
      .split(PART_BREAK_RE)
      .every((part) => IMAGE_PART_RE.test(part)) &&
    isPlain(image.replace(LATEST_RE, ""))
  );
};

// Whether no name around the image, in its line or above it, can be that of a secret.
const isUnnamed = (
  written: string,
  { keys = [], whole = written }: Place
): boolean =>
  !keys.some((key) => isSecretName(String(key))) &&
  isPlain(whole.replace(written, () => "a"));

/** The same for an image, as `text` says it. */
export const quoteImage = (
  written: string,
  place: Place = {},
  text = written
): string =>
  isImageName(text) && isUnnamed(written, place)
    ? `'${text}'`
    : quotePart(written, place.whole ?? written, text);

/**
 * The same for the image that a text with variables stands for. The value of `$REG` in
 * `$REG/auth:latest` stays hidden, since it can be anything.
 */
export const quoteResolvedImage = (
  written: string,
  resolved: string,
  place: Place = {}
): string => {
  const isSaid = !namesSecret(written) || withDefaults(written) === resolved;

  if (
    !isSaid ||
    ![written, resolved].every(isImageName) ||
    !isUnnamed(written, place)
  ) {
    return quoteResolved(written, resolved, place);
  }

  const { masked = () => resolved } = place;

  return masked() === resolved ? `'${resolved}'` : quoteIf(false, resolved);
};

const findCommandSecrets: FindSecrets = (command) => [
  ...findInstructionSecrets(command, "\\"),
  ...findSplitSecrets(command),
];

const SHELL_ARGUMENT_RE =
  /\b(?:(?:[a-z]*sh|su)\s(?:[^\s"']{1,40}\s){0,4}-[a-z]*c|eval)\s+$/u;

const SHELL_ARGUMENT_REACH = 200;
const COMMAND_IN_STRING_RE = /\$\(|`/u;
const NESTED_QUOTE_RE = /'(?:\\'|"'")'|\\["\\$`]/gu;
const HIDDEN_RUN_RE = /\*+/gu;

// A quote that one more level of quotes escapes, with the blanks that keep its place.
const openNestedQuotes = (text: string): string =>
  text.replaceAll(NESTED_QUOTE_RE, (mark) =>
    (mark.startsWith("'") ? "'" : mark.slice(1)).padStart(mark.length)
  );

// Whether a name has more behind it than its value. In `text` each secret is masked at
// its length.
const isOpenText = (text: string): boolean =>
  readingsOf(text.replaceAll(HIDDEN_RUN_RE, REDACTED)).some((reading) =>
    holdsOpenName(withSigns(reading))
  );

// A shell does not say where a value inside of an argument in quotes ends, as in
// `--set 'DB_PASSWORD=two words'`, so that is a text. The one of `sh -c` is a command.
// `hidden` is the same command with each secret masked at its length.
const holdsOpenArgument = (command: string, hidden: string): boolean =>
  findQuotedCommands(command).some((part) => {
    const inner = part.inner.map(({ end, start }) => ({
      end: end - part.start,
      start: start - part.start,
    }));

    const [text, masked] = [command, hidden].map((whole) =>
      hideSpans(whole.slice(part.start, part.end), inner)
    );

    return findShellStrings(text, findCommandStringEnd).some(
      ({ end, start }) => {
        const from = Math.max(0, start - SHELL_ARGUMENT_REACH);
        const shown = masked.slice(start + 1, end - 1);

        if (SHELL_ARGUMENT_RE.test(text.slice(from, start))) {
          return holdsOpenArgument(
            openNestedQuotes(text.slice(start + 1, end - 1)),
            openNestedQuotes(shown)
          );
        }

        const [argument = ""] = shown.split(COMMAND_IN_STRING_RE, 1);

        return isOpenText(argument);
      }
    );
  });

/** The same for the command of a `RUN`. */
export const quoteCommand = (command: string): string => {
  const secrets = findCommandSecrets(command);

  // Few commands name a secret, so most have no argument to look at.
  const shown = show(
    command,
    () => secrets,
    (text) =>
      holdsOpenName(text) &&
      (holdsNamedText(text, HARMLESS_IN_COMMAND_RES) ||
        holdsOpenArgument(command, hideSpans(command, secrets)))
  );

  return `'${markHidden(shown, command)}'`;
};

/** The same for the arguments of an instruction that no shell reads, such as `ADD`. */
export const quoteArguments = (text: string): string =>
  `'${markHidden(show(text, findCommandSecrets), text)}'`;

/** The same for the reason of an ignore comment. */
export const showReason = (reason: string): string => show(reason, findSecrets);

/**
 * The same for the names of an ignore comment, as one text, because `--password value`
 * is two names. It is read with its commas and with blanks for them. A comma parts a
 * flag from its value here, and it can also belong to a password.
 */
export const showNames = (names: string): string =>
  show(names, () => [
    ...findSecrets(names),
    ...findSettingValues(names),
    ...findSecrets(names.replaceAll(",", " ")),
  ]);
