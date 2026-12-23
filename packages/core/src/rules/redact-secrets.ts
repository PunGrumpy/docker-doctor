import {
  findEscapeDirectives,
  stripLeadingBom,
} from "../parsers/dockerfile-directives";
import {
  readHeader,
  readKnownInstructions,
} from "../parsers/dockerfile-parser";
import { splitEnvWords } from "../parsers/env-words";
import { replaceNextLine, trimGoSpace } from "../parsers/go-space";
import { readOnbuildTrigger } from "../parsers/onbuild-trigger";
import { findMatches } from "../text";
import { findEnvSecrets } from "./env-secrets";
import {
  findProviderTokens,
  isMaskedSecretKey,
  isMaskedSecretValue,
  URL_USERINFO_RE,
} from "./secret-keywords";

const REDACTED = "***";

const LINE_BREAK_RE = /\r?\n/gu;
const NOT_A_LINE_BREAK_RE = /[^\r\n]/gu;

// A quoted value may span lines. Its mask keeps the value's line breaks, so
// the masked text has as many lines as the text it came from.
const maskValue = (value: string): string =>
  `${REDACTED}${value.match(LINE_BREAK_RE)?.join("") ?? ""}`;

// A mask as long as the value, so what follows keeps its place in the text. The
// value's later lines are blank, as `maskValue` leaves nothing of them.
const hideValue = (value: string): string => {
  const [first = ""] = value.split("\n", 1);

  return (
    first.replaceAll(NOT_A_LINE_BREAK_RE, (character) =>
      "*".repeat(character.length)
    ) +
    value
      .slice(first.length)
      .replaceAll(NOT_A_LINE_BREAK_RE, (character) =>
        " ".repeat(character.length)
      )
  );
};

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

const isUserCredential = (value: string): boolean => {
  const unquoted = value.replaceAll(QUOTE_EDGES_RE, "");

  return unquoted.includes(":") && !UID_GID_RE.test(unquoted);
};

interface Span {
  end: number;
  start: number;
}

// The span is that of the value.
interface EnvVariable extends Span {
  key: string;
}

interface EnvArguments {
  args: string;
  keyword: string;
}

type Groups = Partial<Record<string, string>>;

// A `Cookie` header only counts inside a quoted shell string. A YAML mapping
// line such as `cookie: enabled` goes through `isSecretMapping` alone.
const isSecretHeader = ({
  name = "",
  sep = "",
  value = "",
}: Groups): boolean =>
  COOKIE_HEADER_RE.test(name)
    ? isLiteralCookie(value)
    : isSecretField(name, sep) && isLiteralCredential(value);

// A trailing `# comment` is not part of the value: `${DB_PASSWORD} # note`
// still names a variable.
const isSecretMapping = ({ key = "", sep = "", value = "" }: Groups): boolean =>
  isSecretField(key, sep) &&
  isLiteralCredential(value.replace(TRAILING_COMMENT_RE, ""));

const isSecretFlag = ({ flag = "", value = "" }: Groups): boolean =>
  looksSecret(flag) && isMaskedSecretValue(value);

const isSecretEnv = ({ key = "", value = "" }: Groups): boolean =>
  looksSecret(key) && isMaskedSecretValue(value.trimEnd());

const hasUserCredential = ({ value = "" }: Groups): boolean =>
  isUserCredential(value);

type FindSpans = (text: string, escapeCharacter: EscapeCharacter) => Span[];

const findUserinfo: FindSpans = (text) =>
  findMatches(text, URL_USERINFO_RE).map((match) => {
    const end = match.index + match[0].length - "@".length;

    return { end, start: end - (match.groups?.userinfo.length ?? 0) };
  });

const findQueries: FindSpans = (text) =>
  findMatches(text, URL_RE).flatMap(({ 0: url, index }) => {
    const query = url.indexOf("?") + 1;

    return query === 0 || query === url.length
      ? []
      : [{ end: index + url.length, start: index + query }];
  });

// For a pattern whose match ends with its `value` group.
const findValues =
  (regex: RegExp, isSecret: (groups: Groups) => boolean): FindSpans =>
  (text) =>
    findMatches(text, regex).flatMap((match) => {
      const groups = match.groups ?? {};
      const end = match.index + match[0].length;

      return isSecret(groups)
        ? [{ end, start: end - (groups.value?.length ?? 0) }]
        : [];
    });

// A value inside quotes is checked word by word when the key around it is
// not a secret.
const findAssignedValues = (text: string, regex: RegExp, from = 0): Span[] =>
  findMatches(text, regex).flatMap((match) => {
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

const findConfigSetSecrets: FindSpans = (text) =>
  findMatches(text, CONFIG_SET_LEAD_RE).flatMap((lead) =>
    findConfigSetValues(text, lead.index + lead[0].length)
  );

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
  findMatches(text, CHPASSWD_PIPE_RE).flatMap((pipe) => {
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

const findCommandPasswords: FindSpans = (text) =>
  PASSWORD_COMMAND_RE.test(text)
    ? [
        ...PASSWORD_ARGUMENTS.flatMap((argument) =>
          findMatches(text, argument.lead).flatMap((lead) =>
            findPasswordArgument(text, lead.index + lead[0].length, argument)
          )
        ),
        ...findChpasswdValues(text),
      ].toSorted((a, b) => a.start - b.start)
    : [];

const findEnvValues = findValues(ENV_SPACE_FORM_RE, isSecretEnv);

// Reads on where BuildKit joins the next line.
const acrossLines =
  (find: FindSpans): FindSpans =>
  (text, escapeCharacter) =>
    find(joinContinuations(text, escapeCharacter), escapeCharacter);

const FINDERS: readonly FindSpans[] = [
  findUserinfo,
  findQueries,
  findValues(USER_FLAG_RE, hasUserCredential),
  findValues(ATTACHED_USER_RE, hasUserCredential),
  findValues(HEADER_RE, isSecretHeader),
  (text) => findAssignedValues(text, ASSIGNMENT_RE),
  findValues(SPACED_FLAG_RE, isSecretFlag),
  acrossLines(findConfigSetSecrets),
  acrossLines(findCommandPasswords),
  acrossLines(findEnvValues),
  // An `ENV` line that continues another instruction, which the joined copy
  // reads as part of that instruction.
  findEnvValues,
  findValues(MAPPING_LINE_RE, isSecretMapping),
  findProviderTokens,
];

// Each finder reads the text without the values found before it.
const findSecrets: FindSpans = (text, escapeCharacter) => {
  const found: Span[][] = [];
  let rest = text;

  for (const find of FINDERS) {
    const spans = find(rest, escapeCharacter);

    rest = replaceSpans(rest, spans, hideValue);
    found.push(spans);
  }

  return found.flat();
};

// A text without its continuations, and where each character was.
interface Joined {
  joined: string;
  places: readonly number[];
}

const omitContinuations = (
  text: string,
  escapeCharacter: EscapeCharacter
): Joined => {
  const places: number[] = [];
  const parts: string[] = [];
  let from = 0;

  const keep = (end: number): void => {
    parts.push(text.slice(from, end));

    for (let index = from; index < end; index += 1) {
      places.push(index);
    }
  };

  for (const { 0: gap, index } of findMatches(
    text,
    LINE_CONTINUATION_RE[escapeCharacter]
  )) {
    keep(index);
    from = index + gap.length;
  }

  keep(text.length);

  return { joined: parts.join(""), places };
};

// A blank that BuildKit does not take for the end of a line, as `\s` finds it.
const withPlainBlanks = (text: string): string =>
  replaceNextLine(text).replaceAll("\r", " ");

const QUOTING_RE = /["'\\`]/gu;

// The variables that an ENV or ARG sets. `ENV KEY value` sets one, and its value
// is the rest of the text.
const findVariables = (
  instruction: string,
  args: string,
  escapeCharacter: EscapeCharacter
): EnvVariable[] => {
  const words = splitEnvWords(args, escapeCharacter);

  const variables = words.map(({ end, start }) => {
    const [key] = args.slice(start, end).split("=", 1);

    return { end, key, start: start + key.length + "=".length };
  });

  const [first] = variables;

  return instruction === "ENV" && first !== undefined && first.start > first.end
    ? words.slice(1, 2).map(({ start }) => ({
        end: args.length,
        key: first.key.replaceAll(QUOTING_RE, ""),
        start,
      }))
    : variables;
};

// A plain value has no other quote and no escape in it. It is in quotes or ends
// at a blank or a quote.
const PLAIN_QUOTED_RE = /(?:"[^"'\\`]*"|'[^"'\\`]*')(?=["'\s]|$)/uy;
const PLAIN_RUN_RE = /[^\s"'\\`]*/uy;
const ESCAPE_CHARACTERS: ReadonlySet<string | undefined> = new Set(["\\", "`"]);

const NOT_PLAIN = -1;

const readAt = (regex: RegExp, text: string, start: number): string => {
  regex.lastIndex = start;

  return regex.exec(text)?.[0] ?? "";
};

// Finds where a plain value ends. The starts have to come in order, because a run
// of characters that holds many values is read once.
const createPlainReader = (args: string): ((start: number) => number) => {
  let runEnd = 0;

  return (start) => {
    const quoted = readAt(PLAIN_QUOTED_RE, args, start);

    if (quoted !== "") {
      return start + quoted.length;
    }

    if (start >= runEnd) {
      runEnd = start + readAt(PLAIN_RUN_RE, args, start).length;
    }

    return runEnd === start || ESCAPE_CHARACTERS.has(args[runEnd])
      ? NOT_PLAIN
      : runEnd;
  };
};

// Where the value of a word inside a variable ends. When it is not plain, the
// program that reads the variable decides how far a quote or an escape reaches,
// so the rest of the variable counts.
const innerValueEnd = (
  args: string,
  end: number,
  plainEnd: number,
  variableEnd: number
): number => {
  // The quote behind a plain value closes the variable around it.
  const isInVariable = isQuote(args[plainEnd])
    ? plainEnd + 1 === variableEnd
    : plainEnd <= variableEnd;

  if (plainEnd !== NOT_PLAIN && isInVariable && end <= plainEnd + 1) {
    return plainEnd;
  }

  const last = Math.max(end, variableEnd);

  return isQuote(args[last - 1]) ? last - 1 : last;
};

// Finds where a value in the arguments ends, given its start and an end before
// which it does not stop. The values have to come in order.
const createEndReader = (
  args: string,
  variables: readonly EnvVariable[]
): ((value: Span) => number) => {
  const readPlain = createPlainReader(args);
  let at = 0;

  return ({ end, start }) => {
    while (at + 1 < variables.length && variables[at + 1].start <= start) {
      at += 1;
    }

    // The rule takes a byte order mark for a blank, so it may find a value where
    // BuildKit sees one word.
    const variable = variables.at(at) ?? { end, start };

    return variable.start === start
      ? variable.end
      : innerValueEnd(args, end, readPlain(start), variable.end);
  };
};

// The secrets that `no-secrets-in-env` reports. The rule ends a value at a
// blank, also inside quotes. To BuildKit, the value of a variable goes on there.
const findReportedSecrets = (
  instruction: string,
  args: string,
  variables: readonly EnvVariable[]
): Span[] => {
  const readEnd = createEndReader(args, variables);

  return findEnvSecrets(instruction, args).flatMap(({ end, key, start }) => {
    const last = readEnd({ end, start });

    // In `password="`, the closing quote is all that stands behind the key.
    return looksSecret(key) && last > start ? [{ end: last, start }] : [];
  });
};

const PAIR_KEY_RE = /(?<![^\s=;&|,(])(?<key>[^\s=;&|,(]+)=/gu;
const LAST_QUOTE_RE = /^.*["'`]/su;

// BuildKit joins the parts around a quote, so `"password"=ab` and `pass"word=ab`
// are pairs too. A quote can also open the text that the key stands in.
const isSecretPairKey = (key: string): boolean => {
  const plain = key.replaceAll(QUOTING_RE, "");

  return (
    looksSecret(plain) ||
    (plain !== key && looksSecret(key.replace(LAST_QUOTE_RE, "")))
  );
};

// What can stand in front of the first literal character of a value: quotes,
// variables, and the start of a default, as in `"${X:-`.
const LEAD_MARK_RE = /[\\`]*["']|\}/uy;
const LEAD_VARIABLE_RE = /\$(?:\w+|\{\w+(?:\}|:?-|:?[?+][^$}]*\}))/uy;

const readLead = (args: string, start: number): string => {
  let end = start;
  let part: string;

  do {
    part =
      readAt(LEAD_MARK_RE, args, end) || readAt(LEAD_VARIABLE_RE, args, end);
    end += part.length;
  } while (part !== "");

  return args.slice(start, end);
};

const SEPARATORS_RE = /[;&|,]+/uy;
const QUOTES_RE = /["']+/uy;
const BLANK_RE = /\s/uy;
const NEXT_JSON_KEY_RE = /,[\\`]*["'][\w.-]+[\\`]*["']\s*:/uy;

// The next key may have blanks in it, as in `Password=;User Id=sa`.
const NEXT_PAIR_RE = /(?:[^\s=;&|,]+|[a-z]+(?:[\\`]?\s[a-z]+)+)=/iuy;

// Whether the text around a pair ends here, as in
// `{"dsn":"password=","user":"app"}`.
const endsText = (args: string, at: number): boolean =>
  at === args.length || readAt(NEXT_JSON_KEY_RE, args, at) !== "";

// Whether a value ends here. A password can start with one of the characters
// that separate pairs, so these end a value only in front of the next pair or at
// the end of the text.
const endsValue = (args: string, at: number): boolean => {
  const next = at + readAt(SEPARATORS_RE, args, at).length;
  const behindQuotes = next + readAt(QUOTES_RE, args, next).length;

  return (
    endsText(args, behindQuotes) ||
    readAt(BLANK_RE, args, behindQuotes) !== "" ||
    (next > at && readAt(NEXT_PAIR_RE, args, next) !== "")
  );
};

const QUOTE_RE = /["']/gu;
const VARIABLE_END_RE = /[\w}]$/u;

// How much of a value is read to judge it. One variable can hold many pairs, and
// the value of each may reach to its end.
const JUDGED_LENGTH = 1000;

// Whether a value holds a literal. A variable at its start stands for all of
// `$X-ab`. In `"$X"ab` and `${X:-ab}` the literal is judged by itself.
const holdsSecret = (args: string, { end, start }: Span): boolean => {
  const lead = readLead(args, start);
  const from = start + lead.length;
  const isQuoteOpen = findMatches(lead, QUOTE_RE).length % 2 === 1;

  if (isQuoteOpen ? endsText(args, from) : endsValue(args, from)) {
    return false;
  }

  const judge = (first: number): string =>
    args.slice(first, Math.min(end, first + JUDGED_LENGTH));

  if (!lead.includes("$")) {
    return isMaskedSecretValue(judge(start));
  }

  const [literal] = judge(from).split("}", 1);

  return !VARIABLE_END_RE.test(lead) && isMaskedSecretValue(literal);
};

// The pairs with a secret key, also those the rule skips, as in
// `DSN="password=ab host=db"` or `DSN=password="ab cd"`. `password=""ab` starts
// like an empty password and `password=\"\" user=app` holds one, so a pair is
// judged once its end is known.
const findPairSecrets = (
  args: string,
  variables: readonly EnvVariable[]
): Span[] => {
  const readEnd = createEndReader(args, variables);
  const spans: Span[] = [];

  for (const { 0: pair, groups, index } of findMatches(args, PAIR_KEY_RE)) {
    const start = index + pair.length;

    // One value can hold many pairs. They are not read again.
    if (
      start >= (spans.at(-1)?.end ?? 0) &&
      isSecretPairKey(groups?.key ?? "")
    ) {
      const value = { end: readEnd({ end: start, start }), start };

      if (holdsSecret(args, value)) {
        spans.push(value);
      }
    }
  }

  return spans;
};

// The secret values of an ENV or ARG, those that `no-secrets-in-env` reports
// included.
const findVariableSecrets = (
  instruction: string,
  args: string,
  escapeCharacter: EscapeCharacter
): Span[] => {
  const variables = findVariables(instruction, args, escapeCharacter);

  const named = variables.filter(
    ({ end, key, start }) =>
      looksSecret(key) && isMaskedSecretValue(args.slice(start, end))
  );

  return [
    ...findReportedSecrets(instruction, args, variables),
    ...findPairSecrets(args, variables),
    ...named,
  ];
};

const moveSpans = (spans: readonly Span[], by: number): Span[] =>
  spans.map(({ end, start }) => ({ end: by + end, start: by + start }));

// The arguments of an ENV or ARG, also as the trigger of an ONBUILD, or null for
// another instruction.
const readEnvArguments = (
  line: string,
  escapeCharacter: EscapeCharacter
): EnvArguments | null => {
  const header = readHeader(line, escapeCharacter);

  if (header === null) {
    return null;
  }

  const { command, instruction, trigger = instruction } = header;

  const { args, instruction: keyword } = (trigger === "ONBUILD"
    ? readOnbuildTrigger(command)
    : null) ?? { args: command, instruction: trigger };

  return keyword === "ENV" || keyword === "ARG" ? { args, keyword } : null;
};

// A heredoc or a Compose file may hold a Dockerfile, whose instructions the
// parser does not list. In a script there, `env` is a command.
const CAPITAL_ENV_RE = /^\s*(?:ARG|ENV|ONBUILD)(?=[\s\\`]|$)/u;

// The secrets of an ENV or ARG in joined lines. BuildKit takes each continuation
// out, so `ENV DB_SEC\` and `RET=value` below it set DB_SECRET.
const findEnvInstructionSecrets = (
  text: string,
  isInstruction: boolean,
  escapeCharacter: EscapeCharacter
): Span[] => {
  const { joined, places } = omitContinuations(text, escapeCharacter);
  const written = trimGoSpace(stripLeadingBom(joined));
  const line = withPlainBlanks(written);
  const env = readEnvArguments(line, escapeCharacter);

  if (env === null) {
    return [];
  }

  const start = line.length - env.args.length;

  const variables =
    isInstruction || CAPITAL_ENV_RE.test(line)
      ? [
          // The flags. ENV and ARG have none, but the rule reads them as
          // variables.
          ...findVariableSecrets("ARG", line.slice(0, start), escapeCharacter),
          ...moveSpans(
            findVariableSecrets(
              env.keyword,
              line.slice(start),
              escapeCharacter
            ),
            start
          ),
        ]
      : [];

  const spans = [
    ...(line === text ? [] : findSecrets(line, escapeCharacter)),
    ...variables,
  ];

  return moveSpans(spans, joined.indexOf(written)).map((span) => ({
    end: places[span.end - 1] + 1,
    start: places[span.start],
  }));
};

/**
 * Masks credentials in text quoted from a scanned file before it becomes
 * part of a diagnostic. Detection stays with the secrets rules. This only
 * keeps a value they would flag, or an absolute path under a secret key, out
 * of messages, reports and PR comments.
 */
export const redactSecrets = (text: string): string =>
  maskSpans(text, inOrder(findSecrets(text, "\\")));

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
// only the lines whose text BuildKit keeps. A line of text may end in a
// backslash too, and an instruction below it starts a run.
const findJoinedRuns = (
  lines: readonly string[],
  instructions: ReadonlySet<number>,
  escapeCharacter: EscapeCharacter
): number[][] => {
  const runs: number[][] = [];
  let run: number[] = [];

  for (const [index, line] of lines.entries()) {
    if (isSkippedLine(line, index)) {
      runs.push([index]);
    } else {
      if (run.length === 0 || instructions.has(index)) {
        run = [];
        runs.push(run);
      }

      run.push(index);

      if (!CONTINUED_LINE_RE[escapeCharacter].test(line)) {
        run = [];
      }
    }
  }

  return runs;
};

const findJoinedSecrets = (
  lines: readonly string[],
  isInstruction: boolean,
  escapeCharacter: EscapeCharacter
): Span[] => {
  const text = lines.join("\n");

  return [
    ...findSecrets(text, escapeCharacter),
    ...findEnvInstructionSecrets(text, isInstruction, escapeCharacter),
  ];
};

// The secrets of each ENV or ARG that starts below the first of these lines. A
// heredoc may write a Dockerfile, where such a line starts an instruction. In a
// script, the shell joins it to the line above, so what the joined lines hide
// stays hidden.
const findLowerEnvSecrets = (
  lines: readonly string[],
  escapeCharacter: EscapeCharacter
): Span[] => {
  const parts: { lines: string[]; start: number }[] = [];
  let start = 0;

  for (const [index, line] of lines.entries()) {
    if (index > 0 && CAPITAL_ENV_RE.test(line)) {
      parts.push({ lines: [], start });
    }

    parts.at(-1)?.lines.push(line);
    start += line.length + "\n".length;
  }

  return parts.flatMap((part) =>
    moveSpans(findJoinedSecrets(part.lines, false, escapeCharacter), part.start)
  );
};

// `redactSecrets` reads a `config set` key and its value across a line
// continuation, so each run of joined lines is masked as one text. A mask
// keeps the line breaks of the value it hides, so the run splits back into
// as many lines as it had.
const redactJoinedRuns = (
  lines: readonly string[],
  instructions: ReadonlySet<number>,
  escapeCharacter: EscapeCharacter
): string[] => {
  const masked = [...lines];

  for (const run of findJoinedRuns(lines, instructions, escapeCharacter)) {
    const runLines = run.map((index) => lines[index]);
    const isInstruction = instructions.has(run[0]);

    const spans = [
      ...findJoinedSecrets(runLines, isInstruction, escapeCharacter),
      ...(isInstruction ? [] : findLowerEnvSecrets(runLines, escapeCharacter)),
    ];

    const joined = maskSpans(runLines.join("\n"), inOrder(spans)).split("\n");

    for (const [position, index] of run.entries()) {
      masked[index] = joined[position];
    }
  }

  return masked;
};

// The instructions are the indexes of the lines where one starts.
const redactLines = (
  lines: readonly string[],
  instructions: ReadonlySet<number>,
  escapeCharacter: EscapeCharacter
): string[] => {
  const joinedRuns = redactJoinedRuns(lines, instructions, escapeCharacter);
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

/**
 * Masks the lines of a file like `redactSecrets`, and also a secret value
 * that starts on a later line than its key: a YAML block scalar under a
 * secret key, the word after a secret flag that ends a line with `\`, or a
 * `config set` value on a line joined to its key with `\`. Lines are joined as
 * BuildKit joins them, with the escape character a Dockerfile sets. An ENV or
 * ARG, also one in a heredoc, is read as `no-secrets-in-env` reads it, and what
 * the rule reports is masked.
 */
export const redactSecretLines = (lines: readonly string[]): string[] => {
  const escapeCharacter = escapeCharacterOf(lines);

  const instructions = readKnownInstructions(
    lines.join("\n"),
    escapeCharacter
  ).map(({ line }) => line - 1);

  return redactLines(lines, new Set(instructions), escapeCharacter);
};

/** Masks the lines of a Compose file, which has no instructions of its own. */
export const redactComposeLines = (lines: readonly string[]): string[] =>
  redactLines(lines, new Set(), "\\");
