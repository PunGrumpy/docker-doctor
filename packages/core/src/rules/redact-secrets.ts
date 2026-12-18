import {
  matchParserDirective,
  stripLeadingBom,
} from "../parsers/dockerfile-directives";
import { parseDockerfile } from "../parsers/dockerfile-parser";
import type { DockerfileInstruction } from "../types/index";
import {
  isMaskedSecretKey,
  isMaskedSecretValue,
  maskProviderTokens,
  URL_USERINFO_RE,
} from "./secret-keywords";

const REDACTED = "***";

const LINE_BREAK_RE = /\r?\n/gu;

// A quoted value may span lines. Its mask keeps the value's line breaks, so
// the masked text has as many lines as the text it came from.
const maskValue = (value: string): string =>
  `${REDACTED}${value.match(LINE_BREAK_RE)?.join("") ?? ""}`;

// `KEY=value` as a shell assignment or a flag (`--password=value`). A value
// in quotes may contain spaces.
const ASSIGNMENT_RE =
  /(?<![^\s=;&|'"`])(?<key>[^\s=;&|'"`]+)=(?<value>"[^"]*"|'[^']*'|[^\s;&|]+)/gu;

// A quoted value can hold `key=value` words of its own, as in
// `PGCONNINFO="host=db password=..."`. The secrets rules split the value at
// whitespace and read each word, so a key here is any run up to `=`.
const QUOTED_VALUE_RE = /^(?<quote>["'])(?<inner>[\s\S]*)\k<quote>$/u;

const QUOTED_WORD_RE = /(?<!\S)(?<key>[^\s=]+)=(?<value>"[^"]*"|'[^']*'|\S+)/gu;

const SPACED_FLAG_RE =
  /(?<flag>--[a-z][\w-]*)(?<gap>\s+)(?<value>[^\s;&|-][^\s;&|]*)/giu;

// `npm config set //registry.npmjs.org/:_authToken <value>`, and the same
// form in yarn and pnpm. The lead is `config` at the start of a word, which
// a tool named `foo-config` also has, or `npm` or `pnpm` for the short form
// `npm set`, any run of whitespace, then `set`. The words after it are read
// one at a time, up to a newline, `;`, `&`, `|` or the word limit. A literal
// value right after a secret key is masked wherever the pair sits, so
// `--location project _authToken <value>` masks the value without knowing
// which flags take a value. A key is neither a flag nor a `key=value`
// assignment, a value is not a flag, and a quoted value is one word. A `--`
// that ends the options may sit between the key and the value.
const CONFIG_SET_LEAD_RE = /(?<!\w)(?:config|p?npm)\s+set\s/gu;
const CONFIG_SET_WORD_RE = /[ \t]*(?<word>"[^"]*"|'[^']*'|[^\s;&|]+)/uy;
const CONFIG_SET_WORD_LIMIT = 8;
const END_OF_OPTIONS = "--";

// BuildKit joins a line that ends in its escape character, then spaces or
// tabs, to the next line, unless that escape character is escaped itself
// (`lineContinuationRegex` in moby/buildkit frontend/dockerfile/parser).
// The escape character is a backslash unless an `escape` directive sets a
// backtick.
export type EscapeCharacter = "\\" | "`";

const LINE_CONTINUATION_RE: Record<EscapeCharacter, RegExp> = {
  "\\": /(?<!\\)\\[ \t]*\r?\n/gu,
  "`": /(?<!`)`[ \t]*\r?\n/gu,
};

const CONTINUED_LINE_RE: Record<EscapeCharacter, RegExp> = {
  "\\": /(?<!\\)\\[ \t]*\r?$/u,
  "`": /(?<!`)`[ \t]*\r?$/u,
};

// A `scheme://host/path?query` URL up to whitespace, a quote, `#`, `;`, `|`,
// `<`, `>` or `&&`. Parentheses belong to the URL (`pkg(v1).tar.gz?token=`),
// so the `)` that closes a `$(curl url?x)` is masked with the query. A signed
// URL keeps its credential in the query (`?token=`, `X-Amz-Signature=`,
// `sig=`), under names the secret-key patterns do not know, so the whole
// query is masked. This matches every URL, not only those with a query, so
// a failed match never rescans text.
const URL_RE =
  /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/(?:&(?!&)|[^\s&#'"`;|<>])*/giu;

// `curl -u user:password`, `--user name:password`, `--proxy-user ...`.
const USER_FLAG_RE =
  /(?<![\w-])(?<flag>--proxy-user|--user|-u)(?<gap>\s+|=)(?<value>"[^"]*"|'[^']*'|[^\s;&|]+)/gu;

// Only the short option takes its value attached: `curl -uuser:password`.
// An unquoted value stops before a quote, a backtick or a closing parenthesis,
// so `sh -c 'curl -uuser:password'` keeps its closing quote.
const ATTACHED_USER_RE =
  /(?<![\w-])(?<flag>-u)(?<value>"[^"]*"|'[^']*'|[^\s;&|'"`)]+)/gu;

// `docker run -u 1000:1000` names a user and a group, not a credential.
const UID_GID_RE = /^\d+:\d+$/u;
const QUOTE_EDGES_RE = /^["']|["']$/gu;

// `"Authorization: Bearer <token>"` inside a shell string: a header name
// right after a quote, and a value up to the closing quote.
const HEADER_RE =
  /(?<open>["'])(?<name>[\w-]+)(?<sep>:[ \t]*)(?<value>(?:(?!\k<open>)[^\r\n])+)/gu;

// `POSTGRES_PASSWORD: value` as a YAML block mapping line, with an optional
// `- ` list marker or `# ` comment marker. A key at the start of the line
// keeps one match from swallowing a later key. The value is the rest of the
// line, so a trailing comment is masked with it.
const MAPPING_LINE_RE =
  /^(?<lead>[ \t]*(?:[-#][ \t]+)?)(?<key>[\w.-]+)(?<sep>:[ \t]+)(?<value>\S[^\r\n]*)/gmu;

// The old `ENV KEY value` form of a Dockerfile, without an equals sign, also
// as an `ONBUILD` trigger. Docker still accepts it and `no-secrets-in-env`
// flags it. The value is the rest of the line.
const ENV_SPACE_FORM_RE =
  /^(?<lead>[ \t]*(?:ONBUILD[ \t]+)?ENV[ \t]+)(?<key>[^\s=]+)(?<sep>[ \t]+)(?<value>\S[^\r\n]*)/gimu;

const TRAILING_COMMENT_RE = /[ \t]#.*$/u;

const AUTH_HEADER_RE = /^(?:proxy-)?authorization$/iu;
const COOKIE_HEADER_RE = /^(?:set-)?cookie$/iu;
const WHITESPACE_RE = /\s+/u;

// Flags and npm keys spell words as `api-key`, `apiKey` or `_authToken`.
// The secret-key patterns expect `api_key` and an `_` before each word.
// The rules test the key as written, so it is masked too.
const CAMEL_BOUNDARY_RE = /(?<=[a-z0-9])(?=[A-Z])/gu;

export const looksSecret = (key: string): boolean =>
  isMaskedSecretKey(key) ||
  isMaskedSecretKey(
    key.replaceAll(CAMEL_BOUNDARY_RE, "_").replaceAll("-", "_")
  );

// `Authorization` and `Proxy-Authorization` carry a credential under a name
// the secret-key patterns do not match. Any other field needs a space after
// the colon, so an image reference such as `auth:1.2` stays visible.
const isSecretField = (name: string, sep: string): boolean =>
  AUTH_HEADER_RE.test(name) || (sep.length > 1 && looksSecret(name));

// The credential of `Bearer <token>` is its last word, so `Bearer $TOKEN`
// stays visible.
const isLiteralCredential = (value: string): boolean =>
  isMaskedSecretValue(value.trim().split(WHITESPACE_RE).at(-1) ?? value);

// A cookie header holds `name=value` pairs, so it is only free of a literal
// when the whole value is one variable reference such as `$SESSION`. Any pair
// or a second word keeps the header masked.
const COOKIE_PAIR_RE = /[\s;]/u;

const isLiteralCookie = (value: string): boolean => {
  const trimmed = value.trim();

  return COOKIE_PAIR_RE.test(trimmed) || isMaskedSecretValue(trimmed);
};

const maskQuery = (url: string): string => {
  const queryStart = url.indexOf("?");

  return queryStart === -1 || queryStart === url.length - 1
    ? url
    : `${url.slice(0, queryStart + 1)}${REDACTED}`;
};

const maskEnvSpaceForm = (
  match: string,
  lead: string,
  key: string,
  sep: string,
  value: string
): string =>
  looksSecret(key) && isMaskedSecretValue(value.trimEnd())
    ? `${lead}${key}${sep}${REDACTED}`
    : match;

const isUserCredential = (value: string): boolean => {
  const unquoted = value.replaceAll(QUOTE_EDGES_RE, "");

  return unquoted.includes(":") && !UID_GID_RE.test(unquoted);
};

const maskNamedValue = (
  match: string,
  lead: string,
  name: string,
  sep: string,
  value: string
): string =>
  isSecretField(name, sep) && isLiteralCredential(value)
    ? `${lead}${name}${sep}${REDACTED}`
    : match;

// A `Cookie` header only counts inside a quoted shell string. A YAML mapping
// line such as `cookie: enabled` goes through `maskNamedValue` alone.
const maskField = (
  match: string,
  open: string,
  name: string,
  sep: string,
  value: string
): string => {
  if (!COOKIE_HEADER_RE.test(name)) {
    return maskNamedValue(match, open, name, sep, value);
  }

  return isLiteralCookie(value) ? `${open}${name}${sep}${REDACTED}` : match;
};

// A trailing `# comment` is not part of the value: `${DB_PASSWORD} # note`
// still names a variable.
const maskMapping = (
  match: string,
  lead: string,
  key: string,
  sep: string,
  rest: string
): string =>
  maskNamedValue(match, lead, key, sep, rest.replace(TRAILING_COMMENT_RE, ""));

// A value inside quotes is checked word by word when the key around it is
// not a secret.
const maskAssignment = (match: string, key: string, value: string): string => {
  if (looksSecret(key) && isMaskedSecretValue(value)) {
    return `${key}=${maskValue(value)}`;
  }

  const quoted = QUOTED_VALUE_RE.exec(value)?.groups;

  if (quoted === undefined) {
    return match;
  }

  const inner = quoted.inner.replaceAll(QUOTED_WORD_RE, maskAssignment);

  return `${key}=${quoted.quote}${inner}${quoted.quote}`;
};

interface Span {
  end: number;
  start: number;
}

// A copy of the text with each line continuation turned into spaces of the
// same length, so a span found in the copy masks the same characters in the
// text.
const joinContinuations = (
  text: string,
  escapeCharacter: EscapeCharacter
): string =>
  text.replaceAll(LINE_CONTINUATION_RE[escapeCharacter], (gap) =>
    " ".repeat(gap.length)
  );

// The spans are in order. One that starts inside an earlier span is skipped.
const maskSpans = (text: string, spans: readonly Span[]): string => {
  const parts: string[] = [];
  let copied = 0;

  for (const span of spans) {
    if (span.start >= copied) {
      parts.push(
        text.slice(copied, span.start),
        maskValue(text.slice(span.start, span.end))
      );
      copied = span.end;
    }
  }

  parts.push(text.slice(copied));

  return parts.join("");
};

const isConfigSetKey = (word: string): boolean =>
  !(word.startsWith("-") || word.includes("=")) && looksSecret(word);

const isConfigSetValue = (word: string): boolean =>
  !word.startsWith("-") && isMaskedSecretValue(word);

// Each lead reads a bounded number of words, and a quoted word ends at the
// next quote of its kind, so the whole pass stays linear in the text.
const findConfigSetValues = (text: string, from: number): Span[] => {
  const spans: Span[] = [];
  let afterKey = false;

  CONFIG_SET_WORD_RE.lastIndex = from;

  for (let count = 0; count < CONFIG_SET_WORD_LIMIT; count += 1) {
    const word = CONFIG_SET_WORD_RE.exec(text)?.groups?.word;

    if (word === undefined) {
      break;
    }

    if (afterKey && isConfigSetValue(word)) {
      const end = CONFIG_SET_WORD_RE.lastIndex;
      spans.push({ end, start: end - word.length });
    }

    afterKey = isConfigSetKey(word) || (afterKey && word === END_OF_OPTIONS);
  }

  return spans;
};

const maskConfigSet = (
  text: string,
  escapeCharacter: EscapeCharacter
): string => {
  const joined = joinContinuations(text, escapeCharacter);

  return maskSpans(
    text,
    [...joined.matchAll(CONFIG_SET_LEAD_RE)].flatMap((lead) =>
      findConfigSetValues(joined, lead.index + lead[0].length)
    )
  );
};

// The value of `ENV KEY value` runs to the end of the instruction, so it may
// start or go on below a line continuation.
const maskContinuedEnvSpaceForm = (
  text: string,
  escapeCharacter: EscapeCharacter
): string => {
  const joined = joinContinuations(text, escapeCharacter);

  return maskSpans(
    text,
    [...joined.matchAll(ENV_SPACE_FORM_RE)].flatMap((match) => {
      const { key = "", value = "" } = match.groups ?? {};
      const end = match.index + match[0].length;

      return looksSecret(key) && isMaskedSecretValue(value.trimEnd())
        ? [{ end, start: end - value.length }]
        : [];
    })
  );
};

// An `ENV` or `ARG` instruction, also as an `ONBUILD` trigger. A file read
// as lines keeps its byte order mark on the first one.
const ENV_ARG_LEAD_RE =
  /^\uFEFF?[ \t]*(?:ONBUILD[ \t]+)?(?<keyword>ENV|ARG)(?=[ \t])/gimu;

const ENV_ARG_INSTRUCTION_RE =
  /^\uFEFF?[ \t]*(?:ONBUILD[ \t]+)?(?:ENV|ARG)[ \t]/iu;

const BLANK_RE = /\s/u;

// BuildKit removes a line continuation, so the halves of a word split by one
// make one word. `origin` gives the index in the text of each character of
// the copy, or is null when the text has no continuation. The `config set`
// pass keeps its own copy with spaces, which reads the halves as two words.
interface StrippedText {
  origin: number[] | null;
  text: string;
}

const stripContinuations = (
  text: string,
  escapeCharacter: EscapeCharacter
): StrippedText => {
  const gaps = [...text.matchAll(LINE_CONTINUATION_RE[escapeCharacter])];

  if (gaps.length === 0) {
    return { origin: null, text };
  }

  const parts: string[] = [];
  const origin: number[] = [];
  let copied = 0;

  const copyUpTo = (end: number): void => {
    parts.push(text.slice(copied, end));

    for (let index = copied; index < end; index += 1) {
      origin.push(index);
    }
  };

  for (const gap of gaps) {
    copyUpTo(gap.index);
    copied = gap.index + gap[0].length;
  }

  copyUpTo(text.length);

  return { origin, text: parts.join("") };
};

interface Word extends Span {
  // The last character closes a quoted span.
  closed: boolean;
}

// BuildKit's `parseWords`: a word ends at whitespace outside quotes, the
// escape character keeps the next character in the word, and inside double
// quotes it keeps an escaped quote in the span. `;`, `&` and `|` are text.
const readWord = (
  text: string,
  { end, start }: Span,
  escapeCharacter: EscapeCharacter
): Word => {
  let closed = false;
  let index = start;
  let quote = "";

  while (index < end && (quote !== "" || !BLANK_RE.test(text[index]))) {
    const character = text[index];

    closed = quote !== "" && character === quote;

    if (character === escapeCharacter && quote !== "'") {
      index += 2;
    } else {
      if (quote === "" && (character === '"' || character === "'")) {
        quote = character;
      } else if (character === quote) {
        quote = "";
      }

      index += 1;
    }
  }

  return { closed, end: Math.min(index, end), start };
};

const readWords = (
  text: string,
  { end, start }: Span,
  escapeCharacter: EscapeCharacter
): Word[] => {
  const words: Word[] = [];
  let index = start;

  while (index < end) {
    if (BLANK_RE.test(text[index])) {
      index += 1;
    } else {
      const word = readWord(text, { end, start: index }, escapeCharacter);

      words.push(word);
      index = word.end;
    }
  }

  return words;
};

// The value is checked first because the key patterns cost more.
const secretValueSpan = (key: string, value: string, end: number): Span[] =>
  key.length > 0 && isMaskedSecretValue(value) && looksSecret(key)
    ? [{ end, start: end - value.length }]
    : [];

const isQuote = (character: string | undefined): boolean =>
  character === '"' || character === "'";

const skipTo = (
  text: string,
  { end, start }: Span,
  stop: (character: string) => boolean
): number => {
  let index = start;

  while (index < end && !stop(text[index])) {
    index += 1;
  }

  return index;
};

// How a quoted region reads the escape character. Outside single quotes it
// keeps an escaped double quote or escape character as that one character.
// Any other character after it stays a character of its own.
interface Region extends Span {
  escapeCharacter: EscapeCharacter;
  quote: string;
  // The region is a word with no key that a quote closes right after it.
  takesCloser: boolean;
}

interface Token {
  character: string;
  next: number;
}

const escapesNext = (text: string, index: number, region: Region): boolean => {
  if (region.quote === "'" || index + 1 >= region.end) {
    return false;
  }

  const after = text[index + 1];

  return (
    text[index] === region.escapeCharacter &&
    (after === '"' || after === region.escapeCharacter)
  );
};

const tokenAt = (text: string, index: number, region: Region): Token =>
  escapesNext(text, index, region)
    ? { character: text[index + 1], next: index + 2 }
    : { character: text[index], next: index + 1 };

const INNER_ESCAPE = "\\";

// An inner value that opens with a quote, or with an escaped double quote,
// ends after the first closer of its kind that whitespace or the end of the
// region follows. A closer after a backslash, or with more text right after
// it as in `'it's'`, is part of the value. With no closer the value runs to
// the end of the region. Any other value runs to whitespace.
const innerValueEnd = (text: string, start: number, region: Region): number => {
  if (start >= region.end) {
    return start;
  }

  const opener = tokenAt(text, start, region);

  if (!isQuote(opener.character)) {
    return skipTo(text, { end: region.end, start }, (c) => BLANK_RE.test(c));
  }

  let index = opener.next;

  while (index < region.end) {
    const token = tokenAt(text, index, region);

    if (
      token.character === opener.character &&
      (token.next >= region.end || BLANK_RE.test(text[token.next]))
    ) {
      return token.next;
    }

    index =
      token.character === INNER_ESCAPE && token.next < region.end
        ? tokenAt(text, token.next, region).next
        : token.next;
  }

  return region.end;
};

// The `key=value` words inside a value, as the secrets rules find them by
// splitting at whitespace. `first` says a word starts at `start`, right
// after an opening quote.
const findInnerValues = (
  text: string,
  region: Region,
  first: boolean
): Span[] => {
  const spans: Span[] = [];
  let atWordStart = first;
  let index = region.start;

  // The shell pass reads the closer of such a word as part of an unquoted
  // value before it and masks it, so this mask takes it too and the line
  // prints as it always has.
  const takesCloser = (equals: number, end: number): boolean =>
    region.takesCloser &&
    end === region.end &&
    end > equals + 1 &&
    !isQuote(tokenAt(text, equals + 1, region).character);

  const readValue = (keyStart: number, equals: number): number => {
    const valueEnd = innerValueEnd(text, equals + 1, region);
    const end = takesCloser(equals, valueEnd) ? valueEnd + 1 : valueEnd;

    spans.push(
      ...secretValueSpan(
        text.slice(keyStart, equals),
        text.slice(equals + 1, end),
        end
      )
    );

    return end;
  };

  while (index < region.end) {
    if (BLANK_RE.test(text[index])) {
      atWordStart = true;
      index += 1;
    } else if (atWordStart) {
      const equals = skipTo(
        text,
        { end: region.end, start: index },
        (c) => c === "=" || BLANK_RE.test(c)
      );

      index =
        equals > index && text[equals] === "="
          ? readValue(index, equals)
          : equals;
      atWordStart = false;
    } else {
      index += 1;
    }
  }

  return spans;
};

// A `key=value` word masks its value up to the end of the word. A word that
// opens with a quote has no key of its own. A value that is not masked
// whole is read for `key=value` words of its own, as in
// `PGCONNINFO="host=db password=..."`.
const findWordValues = (
  text: string,
  word: Word,
  escapeCharacter: EscapeCharacter
): Span[] => {
  const end = word.end - (word.closed ? 1 : 0);

  const regionFrom = (opening: number): [Region, boolean] => {
    const quoted = isQuote(text[opening]);

    return [
      {
        end,
        escapeCharacter,
        quote: quoted ? text[opening] : "",
        start: quoted ? opening + 1 : opening,
        takesCloser: quoted && word.closed && opening === word.start,
      },
      quoted,
    ];
  };

  const equals = isQuote(text[word.start])
    ? word.end
    : skipTo(text, word, (c) => c === "=");

  if (equals === word.end) {
    return findInnerValues(text, ...regionFrom(word.start));
  }

  const whole = secretValueSpan(
    text.slice(word.start, equals),
    text.slice(equals + 1, word.end),
    word.end
  );

  return whole.length > 0
    ? whole
    : findInnerValues(text, ...regionFrom(equals + 1));
};

// `ENV KEY value` with no `=` in the first word is the old form, whose
// value is the rest of the instruction.
const findEnvArgValues = (
  text: string,
  keyword: string,
  words: readonly Word[],
  escapeCharacter: EscapeCharacter
): Span[] => {
  const [first, second] = words;
  const last = words.at(-1);

  const valuesOf = (word: Word): Span[] =>
    findWordValues(text, word, escapeCharacter);

  if (
    first === undefined ||
    keyword.toUpperCase() === "ARG" ||
    text.slice(first.start, first.end).includes("=")
  ) {
    return words.flatMap(valuesOf);
  }

  if (second === undefined || last === undefined) {
    return [];
  }

  const rest = secretValueSpan(
    text.slice(first.start, first.end),
    text.slice(second.start, last.end),
    last.end
  );

  return rest.length > 0 ? rest : words.slice(1).flatMap(valuesOf);
};

// The value of an `ENV` or `ARG` secret runs to the end of its word, or of
// the instruction in the old `ENV KEY value` form, so it may start or go on
// below a line continuation.
const maskEnvArgValues = (
  text: string,
  escapeCharacter: EscapeCharacter
): string => {
  const stripped = stripContinuations(text, escapeCharacter);

  const originOf = (index: number): number =>
    stripped.origin === null ? index : stripped.origin[index];

  const spans = [...stripped.text.matchAll(ENV_ARG_LEAD_RE)].flatMap((lead) => {
    const start = lead.index + lead[0].length;
    const lineEnd = stripped.text.indexOf("\n", start);
    const end = lineEnd === -1 ? stripped.text.length : lineEnd;

    return findEnvArgValues(
      stripped.text,
      lead.groups?.keyword ?? "",
      readWords(stripped.text, { end, start }, escapeCharacter),
      escapeCharacter
    );
  });

  return maskSpans(
    text,
    spans.map(({ end, start }) => ({
      end: originOf(end - 1) + 1,
      start: originOf(start),
    }))
  );
};

// The ENV and ARG pass leaves `password=***"` where it masked a quoted value
// inside a quoted word. The shell pass would read `***"` as the value and
// drop the closing quote.
const MASKED_VALUE_RE = /^\*\*\*["']*$/u;

const maskEnvArgAssignment = (
  match: string,
  key: string,
  value: string
): string =>
  MASKED_VALUE_RE.test(value) ? match : maskAssignment(match, key, value);

// `envArg` says the text is one Dockerfile `ENV` or `ARG` instruction. Its
// values are read as BuildKit reads them, before a shell pattern masks part
// of a value and moves its quotes. Any other text, such as a heredoc body
// or a Compose file, keeps the shell reading.
const redactText = (
  text: string,
  escapeCharacter: EscapeCharacter,
  envArg = false
): string => {
  const flagsMasked = (envArg ? maskEnvArgValues(text, escapeCharacter) : text)
    .replaceAll(URL_USERINFO_RE, `$<scheme>${REDACTED}@`)
    .replaceAll(URL_RE, maskQuery)
    .replaceAll(
      USER_FLAG_RE,
      (match, flag: string, gap: string, value: string) =>
        isUserCredential(value) ? `${flag}${gap}${maskValue(value)}` : match
    )
    .replaceAll(ATTACHED_USER_RE, (match, flag: string, value: string) =>
      isUserCredential(value) ? `${flag}${maskValue(value)}` : match
    )
    .replaceAll(HEADER_RE, maskField)
    .replaceAll(ASSIGNMENT_RE, envArg ? maskEnvArgAssignment : maskAssignment)
    .replaceAll(
      SPACED_FLAG_RE,
      (match, flag: string, gap: string, value: string) =>
        looksSecret(flag) && isMaskedSecretValue(value)
          ? `${flag}${gap}${REDACTED}`
          : match
    );

  // The line pass still masks an `ENV` line that continues another
  // instruction, which the joined copy reads as part of that instruction.
  const masked = maskContinuedEnvSpaceForm(
    maskConfigSet(flagsMasked, escapeCharacter),
    escapeCharacter
  )
    .replaceAll(ENV_SPACE_FORM_RE, maskEnvSpaceForm)
    .replaceAll(MAPPING_LINE_RE, maskMapping);

  return maskProviderTokens(masked, REDACTED);
};

/**
 * Masks credentials in text quoted from a scanned file before it becomes
 * part of a diagnostic. Detection stays with the secrets rules. This only
 * keeps a value they would flag, or an absolute path under a secret key, out
 * of messages, reports and PR comments.
 */
export const redactSecrets = (text: string): string => redactText(text, "\\");

/**
 * Masks one Dockerfile instruction, continuations joined, like
 * `redactSecrets`. An `ENV` or `ARG` value is masked to the end of its word
 * as BuildKit reads it.
 */
export const redactDockerfileInstruction = (
  text: string,
  escapeCharacter: EscapeCharacter = "\\"
): string =>
  redactText(text, escapeCharacter, ENV_ARG_INSTRUCTION_RE.test(text));

// A secret key whose value is a YAML block scalar: `TOKEN: |`, `TOKEN: >-`,
// `TOKEN: |2-`. The value sits on the lines below that are indented deeper
// than the key.
const BLOCK_SCALAR_KEY_RE =
  /^(?<lead>[ \t]*(?:-[ \t]+)?)(?<key>[\w.-]+):[ \t]+(?<indicator>[|>].*)$/u;

const BLOCK_INDICATOR_RE = /^[|>](?:[1-9][-+]?|[-+][1-9]?)?$/u;

// A flag at the end of a line continued with a backslash: `--password \`.
// Its value is the first word of the next line. This reads the line without
// its continuation.
const TRAILING_FLAG_RE = /(?<![\w-])(?<flag>--?[a-z][\w-]*)[ \t]+$/iu;

// BuildKit drops a comment or blank line inside a continuation, and the
// continuation goes on past it.
const SKIPPED_LINE_RE = /^\s*(?:#[^\n]*)?$/u;

const LEADING_WORD_RE =
  /^(?<indent>[ \t]*)(?<value>"[^"]*"|'[^']*'|[^\s;&|\\]+)/u;

const INDENT_RE = /^[ \t]*/u;

// Where the next lines of a file hold the value of a secret named above.
type Continuation =
  | { kind: "block"; keyColumn: number }
  | { kind: "nextWord" }
  | { kind: "none" };

// `|-`, `>2` or `| # note`. Split at the first blank instead of stripping
// the comment with a pattern, which backtracks on a run of `\t#`.
const isBlockIndicator = (text: string): boolean => {
  const blank = text.search(/[ \t]/u);
  const indicator = blank === -1 ? text : text.slice(0, blank);
  const rest = blank === -1 ? "" : text.slice(blank).trimStart();

  return (
    BLOCK_INDICATOR_RE.test(indicator) && (rest === "" || rest.startsWith("#"))
  );
};

const continuationAfter = (
  line: string,
  escapeCharacter: EscapeCharacter
): Continuation => {
  const block = BLOCK_SCALAR_KEY_RE.exec(line)?.groups;

  if (
    block !== undefined &&
    isBlockIndicator(block.indicator) &&
    looksSecret(block.key)
  ) {
    return { keyColumn: block.lead.length, kind: "block" };
  }

  const continued = CONTINUED_LINE_RE[escapeCharacter].exec(line);

  const flag =
    continued === null
      ? undefined
      : TRAILING_FLAG_RE.exec(line.slice(0, continued.index))?.groups?.flag;

  return flag !== undefined && looksSecret(flag)
    ? { kind: "nextWord" }
    : { kind: "none" };
};

const isInBlock = (line: string, keyColumn: number): boolean => {
  const indent = INDENT_RE.exec(line)?.[0] ?? "";

  return indent.length === line.length || indent.length > keyColumn;
};

const maskBlockLine = (line: string): string => {
  const indent = INDENT_RE.exec(line)?.[0] ?? "";

  return indent.length === line.length ? line : `${indent}${REDACTED}`;
};

const maskLeadingWord = (line: string): string =>
  line.replace(LEADING_WORD_RE, (match, indent: string, value: string) =>
    isMaskedSecretValue(value) ? `${indent}${REDACTED}` : match
  );

// The escape directive sits in the run of parser directives at the top of
// a Dockerfile. Any other file has none, so it keeps the backslash.
export const escapeCharacterOf = (
  lines: readonly string[]
): EscapeCharacter => {
  for (const [index, line] of lines.entries()) {
    const directive = matchParserDirective(
      index === 0 ? stripLeadingBom(line) : line
    );

    if (directive === null) {
      break;
    }

    if (directive.key === "escape") {
      return directive.value === "`" ? "`" : "\\";
    }
  }

  return "\\";
};

// The indexes of the lines BuildKit joins into one, each run in order. A
// comment or blank line is a run of its own, so the run around it holds
// only the lines whose text BuildKit keeps.
const findJoinedRuns = (
  lines: readonly string[],
  escapeCharacter: EscapeCharacter
): number[][] => {
  const runs: number[][] = [];
  let run: number[] = [];

  for (const [index, line] of lines.entries()) {
    if (SKIPPED_LINE_RE.test(line)) {
      runs.push([index]);
    } else {
      run.push(index);

      if (!CONTINUED_LINE_RE[escapeCharacter].test(line)) {
        runs.push(run);
        run = [];
      }
    }
  }

  if (run.length > 0) {
    runs.push(run);
  }

  return runs;
};

const ONBUILD_ENV_ARG_RE = /^(?:ENV|ARG)\s/iu;

const isEnvArg = ({ args, instruction }: DockerfileInstruction): boolean =>
  instruction === "ENV" ||
  instruction === "ARG" ||
  (instruction === "ONBUILD" && ONBUILD_ENV_ARG_RE.test(args));

// The indexes of the lines that start an `ENV` or `ARG` instruction. A line
// in a heredoc body is not one, whatever it starts with.
const findEnvArgLines = (lines: readonly string[]): Set<number> => {
  try {
    return new Set(
      parseDockerfile(lines.join("\n")).flatMap((inst) =>
        isEnvArg(inst) ? [inst.line - 1] : []
      )
    );
  } catch {
    return new Set();
  }
};

// `redactSecrets` reads a `config set` key and its value across a line
// continuation, so each run of joined lines is masked as one text. A mask
// keeps the line breaks of the value it hides, so the run splits back into
// as many lines as it had.
const redactJoinedRuns = (
  lines: readonly string[],
  escapeCharacter: EscapeCharacter,
  envArgLines: ReadonlySet<number>
): string[] => {
  const masked = [...lines];

  for (const run of findJoinedRuns(lines, escapeCharacter)) {
    const joined = redactText(
      run.map((index) => lines[index]).join("\n"),
      escapeCharacter,
      envArgLines.has(run[0])
    ).split("\n");

    for (const [position, index] of run.entries()) {
      masked[index] = joined[position];
    }
  }

  return masked;
};

export interface RedactLinesOptions {
  /** The lines are a Dockerfile, so its `ENV` and `ARG` values are read as BuildKit reads them. */
  dockerfile?: boolean;
}

/**
 * Masks the lines of a file like `redactSecrets`, and also a secret value
 * that starts on a later line than its key: a YAML block scalar under a
 * secret key, the word after a secret flag that ends a line with `\`, or a
 * `config set` or `ENV KEY value` value on a line joined to its key with
 * `\`. Lines are joined as BuildKit joins them, with the escape character a
 * Dockerfile sets.
 */
export const redactSecretLines = (
  lines: readonly string[],
  { dockerfile = false }: RedactLinesOptions = {}
): string[] => {
  const escapeCharacter = escapeCharacterOf(lines);
  const envArgLines = dockerfile ? findEnvArgLines(lines) : new Set<number>();
  const joinedRuns = redactJoinedRuns(lines, escapeCharacter, envArgLines);
  let continuation: Continuation = { kind: "none" };

  return lines.map((line, index) => {
    if (
      continuation.kind === "block" &&
      isInBlock(line, continuation.keyColumn)
    ) {
      return maskBlockLine(line);
    }

    if (continuation.kind === "nextWord" && SKIPPED_LINE_RE.test(line)) {
      return joinedRuns[index];
    }

    const masked =
      continuation.kind === "nextWord"
        ? maskLeadingWord(joinedRuns[index])
        : joinedRuns[index];

    continuation = continuationAfter(line, escapeCharacter);

    return masked;
  });
};
