import {
  matchParserDirective,
  stripLeadingBom,
} from "../parsers/dockerfile-directives";
import {
  isMaskedSecretValue,
  isSecretKey,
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
type EscapeCharacter = "\\" | "`";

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

// The old `ENV KEY value` form of a Dockerfile, without an equals sign.
// Docker still accepts it and `no-secrets-in-env` flags it. The value is the
// rest of the line.
const ENV_SPACE_FORM_RE =
  /^(?<lead>[ \t]*ENV[ \t]+)(?<key>[^\s=]+)(?<sep>[ \t]+)(?<value>\S[^\r\n]*)/gimu;

const TRAILING_COMMENT_RE = /[ \t]#.*$/u;

const AUTH_HEADER_RE = /^(?:proxy-)?authorization$/iu;
const COOKIE_HEADER_RE = /^(?:set-)?cookie$/iu;
const WHITESPACE_RE = /\s+/u;

// Flags and npm keys spell words as `api-key`, `apiKey` or `_authToken`.
// The secret-key patterns expect `api_key` and an `_` before each word.
// The rules test the key as written, and splitting `versionPassword` makes
// an allowed word, so the key as written is masked too.
const CAMEL_BOUNDARY_RE = /(?<=[a-z0-9])(?=[A-Z])/gu;

export const looksSecret = (key: string): boolean =>
  isSecretKey(key) ||
  isSecretKey(key.replaceAll(CAMEL_BOUNDARY_RE, "_").replaceAll("-", "_"));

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

interface Span {
  end: number;
  start: number;
}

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

// The words are read from a copy with each line continuation turned into
// spaces of the same length, so a span found there masks the same
// characters in the text.
const maskConfigSet = (
  text: string,
  escapeCharacter: EscapeCharacter
): string => {
  const joined = text.replaceAll(LINE_CONTINUATION_RE[escapeCharacter], (gap) =>
    " ".repeat(gap.length)
  );

  const parts: string[] = [];
  let copied = 0;

  for (const lead of joined.matchAll(CONFIG_SET_LEAD_RE)) {
    const from = lead.index + lead[0].length;

    for (const span of findConfigSetValues(joined, from)) {
      if (span.start >= copied) {
        parts.push(
          text.slice(copied, span.start),
          maskValue(text.slice(span.start, span.end))
        );
        copied = span.end;
      }
    }
  }

  parts.push(text.slice(copied));

  return parts.join("");
};

const redactText = (text: string, escapeCharacter: EscapeCharacter): string => {
  const flagsMasked = text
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
    .replaceAll(ASSIGNMENT_RE, (match, key: string, value: string) =>
      looksSecret(key) && isMaskedSecretValue(value)
        ? `${key}=${maskValue(value)}`
        : match
    )
    .replaceAll(
      SPACED_FLAG_RE,
      (match, flag: string, gap: string, value: string) =>
        looksSecret(flag) && isMaskedSecretValue(value)
          ? `${flag}${gap}${REDACTED}`
          : match
    );

  const masked = maskConfigSet(flagsMasked, escapeCharacter)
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
const escapeCharacterOf = (lines: readonly string[]): EscapeCharacter => {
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

// `redactSecrets` reads a `config set` key and its value across a line
// continuation, so each run of joined lines is masked as one text. A mask
// keeps the line breaks of the value it hides, so the run splits back into
// as many lines as it had.
const redactJoinedRuns = (
  lines: readonly string[],
  escapeCharacter: EscapeCharacter
): string[] => {
  const masked = [...lines];

  for (const run of findJoinedRuns(lines, escapeCharacter)) {
    const joined = redactText(
      run.map((index) => lines[index]).join("\n"),
      escapeCharacter
    ).split("\n");

    for (const [position, index] of run.entries()) {
      masked[index] = joined[position];
    }
  }

  return masked;
};

/**
 * Masks the lines of a file like `redactSecrets`, and also a secret value
 * that starts on a later line than its key: a YAML block scalar under a
 * secret key, the word after a secret flag that ends a line with `\`, or a
 * `config set` value on a line joined to its key with `\`. Lines are joined
 * as BuildKit joins them, with the escape character a Dockerfile sets.
 */
export const redactSecretLines = (lines: readonly string[]): string[] => {
  const escapeCharacter = escapeCharacterOf(lines);
  const joinedRuns = redactJoinedRuns(lines, escapeCharacter);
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
