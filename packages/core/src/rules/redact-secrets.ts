import {
  findEscapeDirectives,
  stripLeadingBom,
} from "../parsers/dockerfile-directives";
import { replaceNextLine } from "../parsers/go-space";
import {
  isMaskedSecretKey,
  isMaskedSecretValue,
  maskProviderTokens,
  URL_USERINFO_RE,
} from "./secret-keywords";

const REDACTED = "***";

const LINE_BREAK_RE = /\r?\n/gu;
const NOT_A_LINE_BREAK_RE = /[^\r\n]/gu;

// A quoted value may span lines. Its mask keeps the value's line breaks, so
// the masked text has as many lines as the text it came from.
const maskValue = (value: string): string =>
  `${REDACTED}${value.match(LINE_BREAK_RE)?.join("") ?? ""}`;

// A mask as long as the value, so what follows keeps its place in the text.
const hideValue = (value: string): string =>
  value.replaceAll(NOT_A_LINE_BREAK_RE, (character) =>
    "*".repeat(character.length)
  );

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
// a tool named `foo-config` also has, or `configure` for
// `aws configure set aws_secret_access_key <value>`, or `npm` or `pnpm` for
// the short form `npm set`, any run of whitespace, then `set`. The words after it are read
// one at a time, up to a newline, `;`, `&`, `|` or the word limit. A literal
// value right after a secret key is masked wherever the pair sits, so
// `--location project _authToken <value>` masks the value without knowing
// which flags take a value. A key is neither a flag nor a `key=value`
// assignment, a value is not a flag, and a quoted value is one word. A `--`
// that ends the options may sit between the key and the value.
const CONFIG_SET_LEAD_RE = /(?<!\w)(?:config(?:ure)?|p?npm)\s+set\s/gu;
const CONFIG_SET_WORD_RE = /[ \t]*(?<word>"[^"]*"|'[^']*'|[^\s;&|]+)/uy;
const CONFIG_SET_WORD_LIMIT = 8;
const END_OF_OPTIONS = "--";

// A password that a command takes as a plain argument. The secret-key
// patterns read a name, and these commands name the password by a short flag
// or by its place: `docker login -p <value>`, `sshpass -p <value>`,
// `mysql -p<value>`, `redis-cli -a <value>`, `redis-server --requirepass
// <value>`. `flag` is the option that takes the password, and no `flag` means
// the first word after the lead is the password. `spaced` and `attached` say
// whether the value may be the next word or may follow the flag in the same
// word. `optionsWithValue` is set for a command that runs another command:
// its own options come first, and these are the ones that take a value. The MySQL clients read `-p <word>` as a prompt and a database name,
// and redis-cli reads `-a` only as a word of its own. A lead ends in a blank
// and never a line break, so a command on the next line is not read.
interface PasswordArgument {
  attached: boolean;
  flag?: string;
  lead: RegExp;
  optionsWithValue?: ReadonlySet<string>;
  spaced: boolean;
}

const PASSWORD_ARGUMENTS: readonly PasswordArgument[] = [
  {
    attached: true,
    flag: "-p",
    lead: /(?<![\w-])docker[ \t]+login[ \t]/gu,
    spaced: true,
  },
  {
    attached: true,
    flag: "-p",
    lead: /(?<![\w-])sshpass[ \t]/gu,
    optionsWithValue: new Set(["-f", "-d", "-P"]),
    spaced: true,
  },
  {
    attached: true,
    flag: "-p",
    lead: /(?<![\w-])(?:mysql(?:dump|admin)?|mariadb(?:-dump|-admin)?)[ \t]/gu,
    spaced: false,
  },
  {
    attached: false,
    flag: "-a",
    lead: /(?<![\w-])redis-cli[ \t]/gu,
    spaced: true,
  },
  {
    attached: false,
    lead: /(?<![\w-])--(?:requirepass|masterauth)[ \t]/gu,
    spaced: true,
  },
];

// A name that every lead and the chpasswd pipe holds. Most lines hold none,
// and a file is masked one joined run at a time, so this keeps the scans
// below off them.
const PASSWORD_COMMAND_RE =
  /docker|sshpass|mysql|mariadb|redis-cli|requirepass|masterauth|chpasswd/u;

// One command holds one password, so the scan of a lead ends at the first
// one. `sshpass -p <value> ssh -p 2222 host` keeps its port.
const PASSWORD_ARGUMENT_WORD_LIMIT = 12;

// `echo 'root:<value>' | chpasswd`, also with `printf` and through `sudo`.
// The scan starts at the pipe and reads the word before it, within a fixed
// window, so a line with many pipes or many words is read once.
const CHPASSWD_PIPE_RE = /\|[ \t]*(?:sudo[ \t]+)?chpasswd(?![\w-])/gu;
const CHPASSWD_WINDOW = 1024;

// What ends the window: entries inside quotes, or one unquoted
// `user:<value>` word. Inside quotes a value may hold a blank or a `;`, and
// `\n` parts one entry from the next.
const CHPASSWD_QUOTED_RES: readonly RegExp[] = [
  /'(?<inner>[^']+)'[ \t]*$/u,
  /"(?<inner>[^"]+)"[ \t]*$/u,
];

const CHPASSWD_WORD_RE =
  /(?:^|\s)[^\s:"'|;&/]+:(?<value>[^\s"'|;&\\]+)(?<tail>(?:\\n)?[ \t]*)$/u;

// A user name holds no colon, and no `/`, which a `sed 's/^/root:/'` has.
const CHPASSWD_USER_RE = /^[^\s:"'/]+$/u;
const ESCAPED_LINE_BREAK = "\\n";

// BuildKit joins a line that ends in its escape character, then spaces or
// tabs, to the next line, unless that escape character is escaped itself
// (`lineContinuationRegex` in moby/buildkit frontend/dockerfile/parser).
// The escape character is a backslash unless an `escape` directive sets a
// backtick.
type EscapeCharacter = "\\" | "`";

const LINE_CONTINUATION_RE: Record<EscapeCharacter, RegExp> = {
  "\\": /(?<!\\)\\[ \t]*\r*\n/gu,
  "`": /(?<!`)`[ \t]*\r*\n/gu,
};

const CONTINUED_LINE_RE: Record<EscapeCharacter, RegExp> = {
  "\\": /(?<!\\)\\[ \t]*\r*$/u,
  "`": /(?<!`)`[ \t]*\r*$/u,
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

// A blank inside a line, for BuildKit or for JavaScript.
const BLANK = String.raw`(?:(?!\n)[\p{White_Space}\uFEFF])`;

// The `--` behind a keyword that BuildKit drops. It may hold empty quotes.
const FLAG_END = `(?:--(?:""|'')*${BLANK}+)?`;

// The old `ENV KEY value` form of a Dockerfile, without an equals sign, also
// as an `ONBUILD` trigger. Docker still accepts it and `no-secrets-in-env`
// flags it. The value is the rest of the line. `^` stands behind a lone
// carriage return too, where only `[ \t]*` may follow. A run of them would
// otherwise be read again from each one.
const ENV_SPACE_FORM_RE = new RegExp(
  String.raw`(?<lead>(?:(?<![^\n])${BLANK}*|^[ \t]*)(?:ONBUILD${BLANK}+${FLAG_END})?ENV${BLANK}+${FLAG_END})(?<key>[^\p{White_Space}\uFEFF=]+)(?<sep>${BLANK}+)(?<value>\S[^\r\n]*)`,
  "gimu"
);

// The start of an instruction that `no-secrets-in-env` reads.
const ENV_OR_ARG = String.raw`(?:ONBUILD${BLANK}+${FLAG_END})?(?:ENV|ARG)${BLANK}`;

const ENV_LINE_RE = new RegExp(
  String.raw`(?<![^\n])${BLANK}*${ENV_OR_ARG}`,
  "iu"
);

const ENV_AT_RE = new RegExp(ENV_OR_ARG, "iuy");
const NOT_BLANK_RE = new RegExp(String.raw`(?!${BLANK})[\s\S]`, "u");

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

// A trailing `# comment` is not part of the value: `${DB_PASSWORD} # note`
// still names a variable.
const maskMapping = (
  match: string,
  lead: string,
  key: string,
  sep: string,
  rest: string
): string =>
  isSecretField(key, sep) &&
  isLiteralCredential(rest.replace(TRAILING_COMMENT_RE, ""))
    ? `${lead}${key}${sep}${REDACTED}`
    : match;

interface Span {
  end: number;
  start: number;
}

type Groups = Partial<Record<string, string>>;

// A `Cookie` header only counts inside a quoted shell string. A YAML mapping
// line such as `cookie: enabled` goes through `maskMapping` alone.
const isSecretHeader = ({
  name = "",
  sep = "",
  value = "",
}: Groups): boolean =>
  COOKIE_HEADER_RE.test(name)
    ? isLiteralCookie(value)
    : isSecretField(name, sep) && isLiteralCredential(value);

const findUserinfo = (text: string): Span[] =>
  [...text.matchAll(URL_USERINFO_RE)].map((match) => {
    const end = match.index + match[0].length - "@".length;

    return { end, start: end - (match.groups?.userinfo.length ?? 0) };
  });

const findQueries = (text: string): Span[] =>
  [...text.matchAll(URL_RE)].flatMap(({ 0: url, index }) => {
    const query = url.indexOf("?") + 1;

    return query === 0 || query === url.length
      ? []
      : [{ end: index + url.length, start: index + query }];
  });

// For a pattern whose match ends with its `value` group.
const findValues =
  (regex: RegExp, isSecret: (groups: Groups) => boolean) =>
  (text: string): Span[] =>
    [...text.matchAll(regex)].flatMap((match) => {
      const groups = match.groups ?? {};
      const end = match.index + match[0].length;

      return isSecret(groups)
        ? [{ end, start: end - (groups.value?.length ?? 0) }]
        : [];
    });

// A value inside quotes is checked word by word when the key around it is
// not a secret.
const findAssignedValues = (text: string, regex: RegExp, from = 0): Span[] =>
  [...text.matchAll(regex)].flatMap((match) => {
    const { key = "", value = "" } = match.groups ?? {};
    const end = from + match.index + match[0].length;
    const start = end - value.length;

    if (looksSecret(key) && isMaskedSecretValue(value)) {
      return [{ end, start }];
    }

    const inner = QUOTED_VALUE_RE.exec(value)?.groups?.inner;

    return inner === undefined
      ? []
      : findAssignedValues(inner, QUOTED_WORD_RE, start + 1);
  });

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
const replaceSpans = (
  text: string,
  spans: readonly Span[],
  replace: (value: string) => string
): string => {
  if (spans.length === 0) {
    return text;
  }

  const parts: string[] = [];
  let copied = 0;

  for (const span of spans) {
    if (span.start >= copied) {
      parts.push(
        text.slice(copied, span.start),
        replace(text.slice(span.start, span.end))
      );
      copied = span.end;
    }
  }

  parts.push(text.slice(copied));

  return parts.join("");
};

const maskSpans = (text: string, spans: readonly Span[]): string =>
  replaceSpans(text, spans, maskValue);

// The spans by where they start, with those that overlap made one.
const inOrder = (spans: readonly Span[]): Span[] => {
  const merged: Span[] = [];

  for (const { end, start } of spans.toSorted((a, b) => a.start - b.start)) {
    const last = merged.at(-1);

    if (last !== undefined && start < last.end) {
      last.end = Math.max(last.end, end);
    } else {
      merged.push({ end, start });
    }
  }

  return merged;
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

const isPasswordArgument = (word: string): boolean =>
  !word.startsWith("-") && isMaskedSecretValue(word);

const isAttachedTo = (flag: string | undefined, word: string): boolean =>
  flag !== undefined && word.startsWith(flag) && word.length > flag.length;

const isQuote = (character: string | undefined): boolean =>
  character === '"' || character === "'";

// What a shell word still holds after a closing quote: `'two words'tail`.
// It stops at a quote and at `(`, `)`, `<`, `>` and a backtick, so the `)`
// of `$(redis-cli -a "$PW")` and a redirection stay out of the value.
// An escaped one, `pa\>ss`, is a character of the value.
const REST_OF_WORD_RE = /(?:[^\s;&|()<>`"'\\]|\\\S?)*/uy;

// A quoted value from just after its opening quote through its closing
// quote on the same line. `\"` inside double quotes is a character of the
// value, not its end.
const REST_OF_DOUBLE_QUOTED_RE = /(?:[^"\\\n]|\\[^\n])*"/uy;
const REST_OF_SINGLE_QUOTED_RE = /[^'\n]*'/uy;

const restOfWord = (text: string, from: number): number => {
  REST_OF_WORD_RE.lastIndex = from;

  return from + (REST_OF_WORD_RE.exec(text)?.[0].length ?? 0);
};

// Where a value that starts at `start` ends, for a word that ends at
// `wordEnd`. A word is cut at a blank and runs through `>` and `)`, so the
// value is read again from its start: through the closing quote when it
// opens with one, as in `-p'two words'`, and on to the end of the shell
// word. A quote alone closes a string around the command, as in
// `sh -c 'mysql -p'`, and is no value.
const valueEnd = (text: string, start: number, wordEnd: number): number => {
  const quote = text[start];

  if (!isQuote(quote)) {
    const end = restOfWord(text, start);

    return isQuote(text[end]) ? wordEnd : end;
  }

  if (wordEnd - start === 1) {
    return start;
  }

  const rest =
    quote === '"' ? REST_OF_DOUBLE_QUOTED_RE : REST_OF_SINGLE_QUOTED_RE;

  rest.lastIndex = start + 1;

  const closed = rest.exec(text)?.[0];

  return closed === undefined
    ? wordEnd
    : restOfWord(text, start + 1 + closed.length);
};

interface Word {
  end: number;
  text: string;
}

// The words from `from` to the end of the command, up to `limit` of them.
const readWords = (text: string, from: number, limit: number): Word[] => {
  const words: Word[] = [];

  CONFIG_SET_WORD_RE.lastIndex = from;

  while (words.length < limit) {
    const word = CONFIG_SET_WORD_RE.exec(text)?.groups?.word;

    if (word === undefined) {
      break;
    }

    words.push({ end: CONFIG_SET_WORD_RE.lastIndex, text: word });
  }

  return words;
};

// Like `findConfigSetValues`, each lead reads a bounded number of words.
const findPasswordArgument = (
  text: string,
  from: number,
  { attached, flag, optionsWithValue, spaced }: PasswordArgument
): Span[] => {
  let afterFlag = flag === undefined;
  let afterOption = false;

  for (const word of readWords(text, from, PASSWORD_ARGUMENT_WORD_LIMIT)) {
    // The value of another option is not read as the flag, even when it
    // looks like it: `sshpass -P -p: -p <value>`.
    if (afterOption) {
      afterOption = false;
      continue;
    }

    const isAttached = attached && isAttachedTo(flag, word.text);

    if (afterFlag || isAttached) {
      const start =
        word.end - word.text.length + (isAttached ? (flag?.length ?? 0) : 0);

      const end = valueEnd(text, start, word.end);

      return end > start && isPasswordArgument(text.slice(start, end))
        ? [{ end, start }]
        : [];
    }

    // The first word that is neither an option nor an option's value is the
    // command to run, and what follows it is that command's own.
    if (optionsWithValue !== undefined && !word.text.startsWith("-")) {
      return [];
    }

    afterOption = optionsWithValue?.has(word.text) ?? false;
    afterFlag = spaced && word.text === flag;
  }

  return [];
};

// The literal values of the `user:<value>` entries in `inner`, which starts
// at `from` in the text.
const findQuotedChpasswdValues = (inner: string, from: number): Span[] => {
  const spans: Span[] = [];
  let start = from;

  for (const entry of inner.split(ESCAPED_LINE_BREAK)) {
    const colon = entry.indexOf(":");
    const value = entry.slice(colon + 1);

    if (
      CHPASSWD_USER_RE.test(entry.slice(0, Math.max(colon, 0))) &&
      value !== "" &&
      isMaskedSecretValue(value)
    ) {
      spans.push({ end: start + entry.length, start: start + colon + 1 });
    }

    start += entry.length + ESCAPED_LINE_BREAK.length;
  }

  return spans;
};

const findChpasswdValues = (text: string): Span[] =>
  [...text.matchAll(CHPASSWD_PIPE_RE)].flatMap((pipe) => {
    const windowStart = Math.max(0, pipe.index - CHPASSWD_WINDOW);
    const entries = text.slice(windowStart, pipe.index);

    const quoted = CHPASSWD_QUOTED_RES.map((regex) => regex.exec(entries)).find(
      (match) => match !== null
    );

    if (quoted !== undefined && quoted !== null) {
      return findQuotedChpasswdValues(
        quoted.groups?.inner ?? "",
        windowStart + quoted.index + 1
      );
    }

    const { tail = "", value = "" } =
      CHPASSWD_WORD_RE.exec(entries)?.groups ?? {};

    const end = pipe.index - tail.length;

    return isMaskedSecretValue(value)
      ? [{ end, start: end - value.length }]
      : [];
  });

const maskCommandArguments = (
  text: string,
  escapeCharacter: EscapeCharacter
): string => {
  if (!PASSWORD_COMMAND_RE.test(text)) {
    return text;
  }

  const joined = joinContinuations(text, escapeCharacter);

  const spans = [
    ...PASSWORD_ARGUMENTS.flatMap((argument) =>
      [...joined.matchAll(argument.lead)].flatMap((lead) =>
        findPasswordArgument(joined, lead.index + lead[0].length, argument)
      )
    ),
    ...findChpasswdValues(joined),
  ];

  return maskSpans(
    text,
    spans.toSorted((a, b) => a.start - b.start)
  );
};

const findEnvValues = (text: string): Span[] =>
  [...text.matchAll(ENV_SPACE_FORM_RE)].flatMap((match) => {
    const { key = "", value = "" } = match.groups ?? {};
    const end = match.index + match[0].length;

    return looksSecret(key) && isMaskedSecretValue(value.trimEnd())
      ? [{ end, start: end - value.length }]
      : [];
  });

// The value of `ENV KEY value` runs to the end of the instruction, so it may
// start or go on below a line continuation.
const maskContinuedEnvSpaceForm = (
  text: string,
  escapeCharacter: EscapeCharacter
): string =>
  maskSpans(text, findEnvValues(joinContinuations(text, escapeCharacter)));

const URL_AND_HEADER_FINDERS = [
  findUserinfo,
  findQueries,
  findValues(USER_FLAG_RE, ({ value = "" }) => isUserCredential(value)),
  findValues(ATTACHED_USER_RE, ({ value = "" }) => isUserCredential(value)),
  findValues(HEADER_RE, isSecretHeader),
];

interface Reading {
  // The text with a mask over each value found.
  rest: string;
  spans: Span[];
}

// Each finder reads the text without the values found before it.
const findUrlsAndHeaders = (text: string): Reading => {
  const found: Span[][] = [];
  let rest = text;

  for (const find of URL_AND_HEADER_FINDERS) {
    const spans = find(rest);

    rest = replaceSpans(rest, spans, hideValue);
    found.push(spans);
  }

  return { rest, spans: found.flat() };
};

// What a text holds between its `gaps`.
const partsBetween = (text: string, gaps: readonly Span[]): Span[] => {
  const parts: Span[] = [];
  let from = 0;

  for (const { end, start } of gaps) {
    parts.push({ end: start, start: from });
    from = end;
  }

  parts.push({ end: text.length, start: from });

  return parts;
};

// A carriage return inside a line is a blank to BuildKit, not the end of a
// value.
const joinWithout = (text: string, gaps: readonly Span[]): string =>
  replaceNextLine(
    partsBetween(text, gaps)
      .map(({ end, start }) => text.slice(start, end))
      .join("")
  ).replaceAll("\r", " ");

// The secrets of the first ENV or ARG in a text without its `gaps`.
const findEnvSecrets = (text: string, gaps: readonly Span[]): Span[] => {
  const joined = joinWithout(text, gaps);
  const envStart = joined.search(ENV_LINE_RE);

  if (envStart === -1) {
    return [];
  }

  // Where each character of the joined text stands in the text.
  const places = partsBetween(text, gaps).flatMap(({ end, start }) =>
    Array.from({ length: end - start }, (_, index) => start + index)
  );

  const { rest, spans } = findUrlsAndHeaders(joined.slice(envStart));

  // The value of `ENV KEY value` is all that follows, a line that starts like
  // an ENV included.
  const envValues = findEnvValues(rest)
    .slice(0, 1)
    .map(({ start }) => ({ end: rest.length, start }));

  return [
    ...spans,
    ...findAssignedValues(rest, ASSIGNMENT_RE),
    ...envValues,
  ].map(({ end, start }) => ({
    end: places[envStart + end - 1] + 1,
    start: places[envStart + start],
  }));
};

// The gaps above a line that starts an ENV or ARG. A break may split the
// keyword, so it is looked for in the joined text.
const findGapsAboveEnv = (text: string, gaps: readonly Span[]): Span[] => {
  const joined = joinWithout(text, gaps);
  let removed = 0;

  return gaps.filter(({ end, start }, index) => {
    const line = text.slice(end, gaps[index + 1]?.start);
    const indent = line.search(NOT_BLANK_RE);

    removed += end - start;
    ENV_AT_RE.lastIndex = end - removed + indent;

    return indent !== -1 && ENV_AT_RE.test(joined);
  });
};

// BuildKit takes a continuation out of the line, so `ENV DB_SEC\` and
// `RET value` below it set DB_SECRET. An ENV or ARG is read in the joined text,
// as the rules read it. A line of text or of a heredoc may end in a backslash
// above it, so it is also read from the first line that starts one, and from
// each such line.
const findJoinedEnvValues = (
  text: string,
  escapeCharacter: EscapeCharacter
): Span[] => {
  const gaps = Array.from(
    text.matchAll(LINE_CONTINUATION_RE[escapeCharacter]),
    ({ 0: gap, index }) => ({ end: index + gap.length, start: index })
  );

  const aboveEnv = findGapsAboveEnv(text, gaps);
  const counts = new Set([0, Math.min(aboveEnv.length, 1), aboveEnv.length]);

  return [...counts].flatMap((count) => {
    const ended = new Set(aboveEnv.slice(0, count));

    return findEnvSecrets(
      text,
      gaps.map((gap) =>
        ended.has(gap) ? { end: gap.end - "\n".length, start: gap.start } : gap
      )
    );
  });
};

const maskKeysAndCommands = (
  text: string,
  escapeCharacter: EscapeCharacter
): string => {
  const flagsMasked = maskSpans(
    text,
    findAssignedValues(text, ASSIGNMENT_RE)
  ).replaceAll(
    SPACED_FLAG_RE,
    (match, flag: string, gap: string, value: string) =>
      looksSecret(flag) && isMaskedSecretValue(value)
        ? `${flag}${gap}${REDACTED}`
        : match
  );

  // The line pass still masks an `ENV` line that continues another
  // instruction, which the joined copy reads as part of that instruction.
  const masked = maskContinuedEnvSpaceForm(
    maskCommandArguments(
      maskConfigSet(flagsMasked, escapeCharacter),
      escapeCharacter
    ),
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
export const redactSecrets = (text: string): string =>
  maskKeysAndCommands(
    maskSpans(text, inOrder(findUrlsAndHeaders(text).spans)),
    "\\"
  );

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

const SKIPPED_LINE_RE = /^\p{White_Space}*(?:#[^\n]*)?$/u;

// BuildKit drops a comment or blank line inside a continuation, and the
// continuation goes on past it. A byte order mark is text to it, except at the
// start of the file.
const isSkippedLine = (line: string, index: number): boolean =>
  SKIPPED_LINE_RE.test(index === 0 ? stripLeadingBom(line) : line);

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
const escapeCharacterOf = ([
  first = "",
  ...rest
]: readonly string[]): EscapeCharacter => {
  const [directive] = findEscapeDirectives([stripLeadingBom(first), ...rest]);

  return directive?.value === "`" ? "`" : "\\";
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
    if (isSkippedLine(line, index)) {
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
    const text = run.map((index) => lines[index]).join("\n");

    // Both readings look at the text as written. The mask of a header would
    // take the continuation at the end of its line along.
    const spans = inOrder([
      ...findUrlsAndHeaders(text).spans,
      ...findJoinedEnvValues(text, escapeCharacter),
    ]);

    const joined = maskKeysAndCommands(
      maskSpans(text, spans),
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
 * `config set` or `ENV KEY value` value on a line joined to its key with
 * `\`. Lines are joined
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

    if (continuation.kind === "nextWord" && isSkippedLine(line, index)) {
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
