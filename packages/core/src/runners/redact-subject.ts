// The mask of version 0.13.0. A fingerprint is a hash of the text that this mask
// gives, and saved baselines hold these hashes. A change here gives their findings
// another fingerprint, so this file has patterns of its own for where a secret can
// stand and for the tokens of a provider. It shares the tests for a secret name and a
// secret value with the mask for output, so a new name there does change the
// fingerprints of the lines that hold one.
import { looksSecret, maskSpans } from "../rules/redact-secrets";
import type { Span } from "../rules/redact-secrets";
import { isMaskedSecretValue, isRealToken } from "../rules/secret-keywords";
import { findMatches } from "../text";

const REDACTED = "***";

const USERINFO_RE =
  /(?<![a-z0-9+.-])(?<scheme>[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]+@/giu;

const QUERY_RE =
  /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/(?:&(?!&)|[^\s&#'"`;|<>])*/giu;

const USER_FLAG_RE =
  /(?<![\w-])(?<lead>(?:--proxy-user|--user|-u)(?:\s+|=))(?<value>"[^"]*"|'[^']*'|[^\s;&|]+)/gu;

const ATTACHED_USER_RE =
  /(?<![\w-])(?<lead>-u)(?<value>"[^"]*"|'[^']*'|[^\s;&|'"`)]+)/gu;

const UID_GID_RE = /^\d+:\d+$/u;
const QUOTE_EDGES_RE = /^["']|["']$/gu;

const HEADER_RE =
  /(?<open>["'])(?<name>[\w-]+)(?<sep>:[ \t]*)(?<value>(?:(?!\k<open>)[^\r\n])+)/gu;

const MAPPING_LINE_RE =
  /^(?<lead>[ \t]*(?:[-#][ \t]+)?)(?<name>[\w.-]+)(?<sep>:[ \t]+)(?<value>\S[^\r\n]*)/gmu;

const AUTH_HEADER_RE = /^(?:proxy-)?authorization$/iu;
const COOKIE_HEADER_RE = /^(?:set-)?cookie$/iu;
const COOKIE_PAIR_RE = /[\s;]/u;
const COMMENT_START_RE = /[ \t]#/u;
const WHITESPACE_RE = /\s+/u;

const ASSIGNMENT_RE =
  /(?<![^\s=;&|'"`])(?<key>[^\s=;&|'"`]+)=(?<value>"[^"]*"|'[^']*'|[^\s;&|]+)/gu;

const QUOTED_VALUE_RE = /^(?<quote>["'])(?<inner>[\s\S]*)\k<quote>$/u;
const QUOTED_WORD_RE = /(?<!\S)(?<key>[^\s=]+)=(?<value>"[^"]*"|'[^']*'|\S+)/gu;

// A flag starts at the first `--` of its word, so `--a--a--a` is read once.
const SPACED_FLAG_RE =
  /(?<![\w-])(?<lead>(?:(?!--[a-z])[\w-])*)(?<flag>--[a-z][\w-]*)(?<gap>\s+)(?<value>[^\s;&|-][^\s;&|]*)/giu;

const CONFIG_SET_LEAD_RE = /(?<!\w)(?:config|p?npm)\s+set\s/gu;
const CONFIG_SET_WORD_RE = /[ \t]*(?<word>"[^"]*"|'[^']*'|[^\s;&|]+)/uy;
const CONFIG_SET_WORD_LIMIT = 8;
const END_OF_OPTIONS = "--";

const ENV_SPACE_FORM_RE =
  /^[ \t]*(?:ONBUILD[ \t]+)?ENV[ \t]+(?<key>[^\s=]+)[ \t]+(?<value>\S[^\r\n]*)/gimu;

const LINE_CONTINUATION_RE = /(?<!\\)\\[ \t]*\r?\n/gu;

// The mask of a value keeps its line breaks.
const maskValue = (value: string): string =>
  maskSpans(value, [{ end: value.length, start: 0 }]);

const maskQuery = (url: string): string => {
  const start = url.indexOf("?") + 1;

  return start === 0 || start === url.length
    ? url
    : `${url.slice(0, start)}${REDACTED}`;
};

const maskUser = (match: string, lead: string, value: string): string => {
  const unquoted = value.replaceAll(QUOTE_EDGES_RE, "");

  return unquoted.includes(":") && !UID_GID_RE.test(unquoted)
    ? `${lead}${maskValue(value)}`
    : match;
};

const isLiteralCookie = (value: string): boolean =>
  COOKIE_PAIR_RE.test(value) || isMaskedSecretValue(value);

const isLiteralField = (name: string, sep: string, value: string): boolean =>
  (AUTH_HEADER_RE.test(name) || (sep.length > 1 && looksSecret(name))) &&
  isMaskedSecretValue(value.trim().split(WHITESPACE_RE).at(-1) ?? value);

const maskHeader = (
  match: string,
  open: string,
  name: string,
  sep: string,
  value: string
): string => {
  const isSecret = COOKIE_HEADER_RE.test(name)
    ? isLiteralCookie(value.trim())
    : isLiteralField(name, sep, value);

  return isSecret ? `${open}${name}${sep}${REDACTED}` : match;
};

const maskMapping = (
  match: string,
  lead: string,
  name: string,
  sep: string,
  value: string
): string => {
  // Only the last line of a value can end in a comment.
  const lastLine =
    Math.max(value.lastIndexOf("\u2028"), value.lastIndexOf("\u2029")) + 1;

  const comment = value.slice(lastLine).search(COMMENT_START_RE);
  const text = comment === -1 ? value : value.slice(0, lastLine + comment);

  return isLiteralField(name, sep, text)
    ? `${lead}${name}${sep}${REDACTED}`
    : match;
};

// Under a key that is not a secret, the words of a value in quotes are read.
const maskAssignment = (match: string, key: string, value: string): string => {
  if (looksSecret(key) && isMaskedSecretValue(value)) {
    return `${key}=${maskValue(value)}`;
  }

  const { inner, quote } = QUOTED_VALUE_RE.exec(value)?.groups ?? {};

  return inner === undefined
    ? match
    : `${key}=${quote}${inner.replaceAll(QUOTED_WORD_RE, maskAssignment)}${quote}`;
};

const maskFlag = (
  match: string,
  lead: string,
  flag: string,
  gap: string,
  value: string
): string =>
  looksSecret(flag) && isMaskedSecretValue(value)
    ? `${lead}${flag}${gap}${REDACTED}`
    : match;

// Each lead reads a bounded number of words, so the scan stays linear.
const readConfigSet = (text: string, from: number): Span[] => {
  const spans: Span[] = [];
  let afterKey = false;

  CONFIG_SET_WORD_RE.lastIndex = from;

  for (let count = 0; count < CONFIG_SET_WORD_LIMIT; count += 1) {
    const word = CONFIG_SET_WORD_RE.exec(text)?.groups?.word;

    if (word === undefined) {
      break;
    }

    const isFlag = word.startsWith("-");
    const isKey = !isFlag && !word.includes("=") && looksSecret(word);

    if (afterKey && !isFlag && isMaskedSecretValue(word)) {
      const end = CONFIG_SET_WORD_RE.lastIndex;
      spans.push({ end, start: end - word.length });
    }

    afterKey = isKey || (afterKey && word === END_OF_OPTIONS);
  }

  return spans;
};

// The words behind one lead can reach past the value of the next. That value then
// starts in front of the end of the last one, and it stays visible.
const findConfigSetValues = (text: string): Span[] => {
  const values: Span[] = [];

  for (const { 0: lead, index } of findMatches(text, CONFIG_SET_LEAD_RE)) {
    for (const value of readConfigSet(text, index + lead.length)) {
      if (value.start >= (values.at(-1)?.end ?? 0)) {
        values.push(value);
      }
    }
  }

  return values;
};

const findEnvValues = (text: string): Span[] =>
  findMatches(text, ENV_SPACE_FORM_RE).flatMap(({ 0: env, groups, index }) => {
    const { key = "", value = "" } = groups ?? {};
    const end = index + env.length;

    return looksSecret(key) && isMaskedSecretValue(value.trimEnd())
      ? [{ end, start: end - value.length }]
      : [];
  });

const PROVIDER_TOKEN_RES = [
  /(?<![A-Za-z0-9])sk-[\w-]{20,}/gu,
  /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{20,}/gu,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/gu,
  /(?<![A-Za-z0-9])github_pat_\w{20,}/gu,
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/gu,
  /(?<![A-Za-z0-9])A(?:KI|SI)A[0-9A-Z]{16}(?![0-9A-Z])/gu,
];

// One kind after the other, because a token can start inside of another one.
const maskTokens = (text: string): string => {
  let masked = text;

  for (const regex of PROVIDER_TOKEN_RES) {
    masked = masked.replaceAll(regex, (token) =>
      isRealToken(token) ? REDACTED : token
    );
  }

  return masked;
};

const maskJoined = (text: string, find: (joined: string) => Span[]): string =>
  maskSpans(
    text,
    find(text.replaceAll(LINE_CONTINUATION_RE, (gap) => " ".repeat(gap.length)))
  );

/** Masks the text that a fingerprint is made from. */
export const redactSubject = (text: string): string => {
  const flagsMasked = text
    .replaceAll(USERINFO_RE, `$<scheme>${REDACTED}@`)
    .replaceAll(QUERY_RE, maskQuery)
    .replaceAll(USER_FLAG_RE, maskUser)
    .replaceAll(ATTACHED_USER_RE, maskUser)
    .replaceAll(HEADER_RE, maskHeader)
    .replaceAll(ASSIGNMENT_RE, maskAssignment)
    .replaceAll(SPACED_FLAG_RE, maskFlag);

  const joinedMasked = maskJoined(
    maskJoined(flagsMasked, findConfigSetValues),
    findEnvValues
  );

  return maskTokens(
    maskSpans(joinedMasked, findEnvValues(joinedMasked)).replaceAll(
      MAPPING_LINE_RE,
      maskMapping
    )
  );
};
