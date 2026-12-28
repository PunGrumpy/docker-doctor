import { includesText } from "../text";
import { isPairName } from "./connection-secrets";
import { MARK_SIGN, markHidden } from "./finding-identity";
import {
  findInstructionSecrets,
  findNamedValues,
  findSecretsAcross,
  findSettingValues,
  findSpacedSecrets,
  findTextSecrets,
  looksSecret,
  maskSpans,
  moveSpans,
  REDACTED,
} from "./redact-secrets";
import type { Span } from "./redact-secrets";
import { isMixed } from "./secret-keywords";

// Controls and format characters (zero-width, bidi, tag characters) that are no
// blanks. One of them can split the name in front of a secret, or part it from the
// word before it. The three signs below count too, so no text can hold one.
const HIDDEN_CHARS_RE =
  /(?:(?!\s)[\p{Cc}\p{Cf}\u{E0000}-\u{E007F}\uE000-\uE002])+/gu;

export const withoutHiddenCharacters = (text: string): string =>
  text.replaceAll(HIDDEN_CHARS_RE, "");

// They stand for a mask, a variable and hidden characters in a text that is judged.
const MASK = "\uE000";
const VARIABLE = "\uE001";
const GAP = "\uE002";

// `$NPM_TOKEN` names a secret that is not in the file. `$kR4t9` can be one that is.
const REFERENCE_RES: readonly RegExp[] = [
  /\$(?:[A-Z_][A-Z\d_]*|[a-z_]+)(?!\w)/gu,
  /\$\{(?:[A-Z_][A-Z\d_]*|[a-z_]+)\}/gu,
];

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
  // A variable, or what is hidden already.
  /["']?\s{0,9}[=:,]?\s{0,9}["']?(?:(?:basic|bearer|token)\s{1,9})?[\uE000\uE001]/iuy,
  // The end of a command, as in `echo "$A" | chpasswd && ls`.
  /["'`]{0,2}\)|[\s"'`)]*(?:&&|\|\||[;|])(?=\s)/uy,
  // The name goes on behind a hidden character.
  /\uE002/uy,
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

const holdsNamedText = (text: string): boolean => {
  for (const { 0: name, index } of text.matchAll(WORD_RE)) {
    const end = index + name.length;

    if (
      isNameAt(text, name, end) &&
      !HARMLESS_RES.some((regex) => matchesAt(regex, text, end))
    ) {
      return true;
    }
  }

  return false;
};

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
  holdsNamedText,
  holdsRandomWord,
  holdsAddress,
  holdsAccount,
  holdsPipedPassword,
  (text) => OPEN_MASK_RE.test(text),
  (text) => URL_PASSWORD_RE.test(text),
  (text) => LOOSE_USER_RE.test(text),
  (text) => PASSWORD_COMMAND_RE.test(text),
];

// Whether a text may hold a secret that no finder found.
const isUnsure = (text: string): boolean => {
  let bare = text.replaceAll(REDACTED, MASK);

  for (const reference of REFERENCE_RES) {
    bare = bare.replaceAll(reference, VARIABLE);
  }

  return SIGNS.some((hasSign) => hasSign(bare));
};

const URL_START_RE = /:\/\/[^/?#\s@]*[?#]/gu;

// `https://two?<value>@host`: a sign in a password starts the query, and what is hidden
// from there on takes the `@` with it.
const holdsCutUser = (text: string): boolean =>
  text.split(WORD_BREAK_RE).some((word) => {
    const at = word.lastIndexOf("@");

    return [...word.matchAll(URL_START_RE)].some(({ index }) => index < at);
  });

type FindSecrets = (text: string) => Span[];

// The one place that decides what a text of the scanned file may show. It hides what
// the finder names, and the whole text when what is left may still hold a secret.
const show = (text: string, find: FindSecrets): string => {
  const masked = maskSpans(text, find(text));

  const readings = new Set(
    ["", GAP].map((gap) => masked.replaceAll(HIDDEN_CHARS_RE, gap))
  );

  return text.includes(MARK_SIGN) ||
    holdsCutUser(text) ||
    [...readings].some(isUnsure)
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

const NAME_END_RE = /[\s=]/u;

// How far the name in front of a text goes, with its `=`.
const lengthOfName = (text: string): number => {
  const end = text.search(NAME_END_RE);

  return end > 0 && text[end] === "=" ? end + 1 : 0;
};

// A list entry cut at a colon is a key to YAML: `API_TOKEN=two words`.
const findEntrySecrets: FindSecrets = (text) => {
  const from = lengthOfName(text);

  return [
    ...findSecrets(text),
    ...findNamedValues(text),
    ...moveSpans(findSpacedSecrets(text.slice(from)), from),
  ];
};

// One short word with no sign in it.
const WHOLE_WORD_RE = /^[\w./-]+$/u;
const LONG_RUN_RE = /[A-Za-z\d]{16}/u;

const isPlainWord = (text: string): boolean =>
  WHOLE_WORD_RE.test(text) && !LONG_RUN_RE.test(text);

// Many rules quote the same name.
const masks = new Map<string, string>();

const mask = (text: string): string => {
  if (isPlainWord(text)) {
    return text;
  }

  const masked = masks.get(text) ?? show(text, findEntrySecrets);

  masks.set(text, masked);

  return masked;
};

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

/**
 * The same for what a text with variables stands for. The value of a variable has lost
 * the name in front of it, so the text as it is written decides too.
 */
export const quoteResolved = (
  written: string,
  resolved: string,
  whole = written
): string =>
  quoteIf(
    isShownIn(whole, written) &&
      isPlain(written) &&
      !(written.match(NAME_RE) ?? []).some(looksSecret),
    resolved
  );

const findCommandSecrets: FindSecrets = (command) => [
  ...findInstructionSecrets(command, "\\"),
  ...findSplitSecrets(command),
];

/** The same for the command of an instruction. */
export const quoteCommand = (command: string): string =>
  `'${markHidden(show(command, findCommandSecrets), command)}'`;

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
