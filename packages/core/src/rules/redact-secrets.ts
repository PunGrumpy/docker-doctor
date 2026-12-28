import {
  findEscapeDirectives,
  stripLeadingBom,
} from "../parsers/dockerfile-directives";
import {
  findHeredocOpeners,
  isHeredocEnd,
  readHeader,
  readKnownInstructions,
} from "../parsers/dockerfile-parser";
import { splitEnvWords } from "../parsers/env-words";
import { replaceNextLine, trimGoSpace } from "../parsers/go-space";
import { readOnbuildTrigger } from "../parsers/onbuild-trigger";
import { ARRAY_START, findQuotedCommands } from "../parsers/quoted-commands";
import {
  findCommandStringEnd,
  findShellStrings,
} from "../parsers/shell-strings";
import { readDockerfileValue } from "../parsers/variable-value";
import { findMatches } from "../text";
import type { DockerfileInstruction } from "../types";
import { findConnectionSecrets, findPairs } from "./connection-secrets";
import type { EnvFacts } from "./env-scopes";
import { readEnvFacts } from "./env-scopes";
import { readEnvSecrets } from "./env-secrets";
import {
  findProviderTokens,
  hasLiteralText,
  isMaskedSecretKey,
  isMaskedSecretValue,
  URL_USERINFO_RE,
} from "./secret-keywords";

const REDACTED = "***";

export interface Span {
  end: number;
  start: number;
}

// The span is that of the value.
interface EnvVariable extends Span {
  key: string;
  /** Where its word starts. */
  wordStart: number;
}

interface EnvArguments {
  args: string;
  keyword: string;
}

// What escapes a character and continues a line in a Dockerfile: a backslash
// unless an `escape` directive sets a backtick.
type EscapeCharacter = "\\" | "`";

type FindSpans = (text: string, escapeCharacter: EscapeCharacter) => Span[];

const LINE_BREAK_RE = /\r?\n|(?:\r$)/gu;

// A quoted value may span lines. Its mask keeps the value's line breaks, so
// the masked text has as many lines as the text it came from. A value at the
// end of a line can take the carriage return of its line break with it.
const maskValue = (value: string): string =>
  `${REDACTED}${value.match(LINE_BREAK_RE)?.join("") ?? ""}`;

// A mask as long as the value, so what follows keeps its place in the text.
const NOT_A_LINE_BREAK_RE = /[^\r\n]/gu;

const hideValue = (value: string): string =>
  value.replaceAll(NOT_A_LINE_BREAK_RE, (character) =>
    "*".repeat(character.length)
  );

/** The spans by where they start, with those that overlap made one. */
export const inOrder = (spans: readonly Span[]): Span[] => {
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

  for (const { end, start } of inOrder(spans)) {
    parts.push(text.slice(copied, start), replace(text.slice(start, end)));
    copied = end;
  }

  parts.push(text.slice(copied));

  return parts.join("");
};

export const maskSpans = (text: string, spans: readonly Span[]): string =>
  replaceSpans(text, spans, maskValue);

/** Masks each span at its length, so the rest of the text keeps its place. */
export const hideSpans = (text: string, spans: readonly Span[]): string =>
  replaceSpans(text, spans, hideValue);

const readAt = (regex: RegExp, text: string, start: number): string => {
  regex.lastIndex = start;

  return regex.exec(text)?.[0] ?? "";
};

// A shell refuses a string that only an escaped quote closes. The secret is in
// the file all the same, so it ends there.
const QUOTED_STRING_RE = /"(?:[^"\\]|\\.)*"|'[^']*'|"[^"]*"/suy;

// A quote later in the word can close a string around the command, so it
// ends a value that began with a quote of its own.
const REST_OF_QUOTED_VALUE_RE = /(?:[^\s;&|)"'`\\]|\\.)*/suy;
const BARE_VALUE_RE = /(?:[^\s;&|\\"']|\\.|["'](?!\s*[,\]]))*/suy;

const isQuote = (character: string | undefined): boolean =>
  character === '"' || character === "'";

// The text of the item follows. The second quote of `sep=',' a=b` opens none.
const OPENS_ITEM_RE = /(?<=[[{,:]\s*)["'](?=[^\s,;&|)\]}])/uy;

// A quote in front of a comma can close an item of a list, as in
// `["API_KEY=<value>","run"]`. It is a part of the value when the last quote of
// its kind in front of the value opens no item, as in `"a='b' password=c',d"`.
const readBareValue = (text: string, start: number): string => {
  const kept = new Set<string>();
  let end = start + readAt(BARE_VALUE_RE, text, start).length;

  const closesItem = (quote: string): boolean =>
    !kept.has(quote) &&
    readAt(OPENS_ITEM_RE, text, text.lastIndexOf(quote, start - 1)) !== "";

  while (isQuote(text[end]) && !closesItem(text[end])) {
    kept.add(text[end]);
    end += 1;
    end += readAt(BARE_VALUE_RE, text, end).length;
  }

  return text.slice(start, end);
};

// A value in quotes may contain blanks and separators, and so may one that
// escapes them.
const readShellValue = (text: string, start: number): string => {
  const quoted = readAt(QUOTED_STRING_RE, text, start);

  return quoted === ""
    ? readBareValue(text, start)
    : quoted + readAt(REST_OF_QUOTED_VALUE_RE, text, start + quoted.length);
};

type ReadValue = (text: string, start: number) => string;

// The `KEY=` of an assignment, how the value of a secret key is read, and a
// value in quotes under any other key.
interface AssignmentForm {
  key: RegExp;
  quoted: RegExp;
  readValue: ReadValue;
}

// `KEY=value` in a shell, as a flag (`--password=value`) or in a list of
// options (`-o username=me,password=value`).
const KEY_RE = /(?<![^\s=;&|,('"`])(?<key>[^\s=;&|,('"`]+)["'`]?=/gu;

// The secrets rules split a value at whitespace and read each word, so a key
// here is any run up to `=`.
const WORD_KEY_RE = /(?<!\S)(?<key>[^\s=]+)=/gu;

const SHELL_ASSIGNMENT: AssignmentForm = {
  key: KEY_RE,
  quoted: QUOTED_STRING_RE,
  readValue: readShellValue,
};

// A quoted value can hold `key=value` words of its own, as in
// `PGCONNINFO="host=db password=..."`, or a list of options.
const QUOTED_WORD_RE = /"[^"]*"|'[^']*'|\S+/uy;

const QUOTED_ASSIGNMENT: AssignmentForm = {
  key: WORD_KEY_RE,
  quoted: QUOTED_STRING_RE,
  readValue: (text, start) => readAt(QUOTED_WORD_RE, text, start),
};

// BuildKit drops every blank in front of an instruction, and a byte order mark
// in front of the file. After a keyword it takes five of them, and the secrets
// rule takes any.
const BLANK = String.raw`(?:(?!\n)[\p{White_Space}\uFEFF])`;

// The `--` behind a keyword that BuildKit drops. It may hold empty quotes.
const FLAG_END = `(?:--(?:""|'')*${BLANK}+)?`;

const INSTRUCTION = String.raw`(?<![^\n])${BLANK}*(?:ONBUILD${BLANK}+${FLAG_END})*`;

const PAIRS_RE = new RegExp(
  String.raw`${INSTRUCTION}(?:ENV|ARG|LABEL)${BLANK}+${FLAG_END}(?<pairs>[^\n]+)`,
  "gu"
);

const QUOTING_RE = /["'\\`]/gu;

// `--password value`, or `-password value` as Go and Java tools spell it, or
// `--password: value` as in YAML. A flag starts a word, so a long word such as
// `--a--a--a` is read once and not again from each of its dashes. The value is
// read apart, because the value of one flag can hold another:
// `sh -c 'login --password value'`.
const SPACED_FLAG_RE = /(?<![\w-])(?<flag>--?[a-z][\w-]*):?\s+(?!-)/giu;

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

const CONFIG_SET_WORD_RE =
  /[ \t]*(?<word>"(?:[^"\\]|\\.)*"|"[^"]*"|'[^']*'|[^\s;&|]+)/suy;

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

// A name that every lead holds. Most lines hold none, and a file is masked one
// joined run at a time, so this keeps the scans below off them.
const PASSWORD_COMMAND_RE =
  /docker|sshpass|mysql|mariadb|redis-cli|requirepass|masterauth/u;

// One command holds one password, so the scan of a lead ends at the first
// one. `sshpass -p <value> ssh -p 2222 host` keeps its port.
const PASSWORD_ARGUMENT_WORD_LIMIT = 12;

// `echo 'root:<value>' | chpasswd`, also with `printf`, through `sudo`, and with the
// path of the command. A slip such as `chpasswdd` shows the same password.
const CHPASSWD_PIPE_RE =
  /\|[ \t]*(?:sudo[ \t]+)?(?:[\w./-]{0,64}\/)?chpasswd/gu;

// A value may hold a blank or a `;`, and a line break or `\n` parts one entry
// from the next. A user name holds no colon, and no `/`, which a
// `sed 's/^/root:/'` has.
const CHPASSWD_USER_RE = /^[^\s:"'/]+$/u;
const CHPASSWD_ENTRY_RE = /(?:(?!\\n)[^\n])+/gu;

// BuildKit joins a line that ends in its escape character, then spaces or
// tabs, to the next line, unless that escape character is escaped itself
// (`lineContinuationRegex` in moby/buildkit frontend/dockerfile/parser).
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
const USER_FLAG_RE = /(?<![\w-])(?:--proxy-user|--user|-u)(?:\s+|=)/gu;

// Only the short option takes its value attached: `curl -uuser:password`.
// An unquoted value stops before a quote, a backtick or a closing parenthesis,
// so `sh -c 'curl -uuser:password'` keeps its closing quote.
const ATTACHED_USER_RE =
  /(?<![\w-])-u(?!=)(?<value>"[^"]*"|'[^']*'|[^\s;&|'"`)]+)/gu;

// `docker run -u 1000:1000` names a user and a group, not a credential.
const UID_GID_RE = /^\d+:\d+$/u;
const QUOTE_EDGES_RE = /^["']|["']$/gu;

// `"Authorization: Bearer <token>"` inside a shell string: a header name
// right after a quote, and a value up to the closing quote.
const HEADER_RE =
  /(?<open>["'])(?<name>[\w-]+)(?<sep>:[ \t]*)(?<value>(?:(?!\k<open>)[^\r\n])+)/gu;

// The same with an escaped quote in the value: `"Cookie: a=\"b c\""`.
const ESCAPED_HEADER_RE =
  /(?<!\\)"(?<name>[\w-]+)(?<sep>:[ \t]*)(?<value>(?:[^"\\\r\n]|\\[^\r\n])+)/gu;

// `POSTGRES_PASSWORD: value` as a YAML block mapping line, with an optional
// `- ` list marker or `# ` comment marker. A key at the start of the line
// keeps one match from swallowing a later key. The value is the rest of the
// line, so a trailing comment is masked with it.
const MAPPING_LINE_RE =
  /^[ \t]*(?:[-#][ \t]+)?(?<key>[\w.-]+)(?<sep>:[ \t]+)(?<value>\S[^\r\n]*)/gmu;

// The old `ENV KEY value` form of a Dockerfile, without an equals sign, also
// as an `ONBUILD` trigger. Docker still accepts it and `no-secrets-in-env`
// flags it. The value is the rest of the line.
const ENV_SPACE_FORM_RE = new RegExp(
  String.raw`${INSTRUCTION}ENV${BLANK}+${FLAG_END}(?<key>[^\p{White_Space}\uFEFF=]+)${BLANK}+(?<value>[^\n]+)`,
  "giu"
);

// Quotes around a whole assignment, as in `export "API_KEY=two words"`.
const DOUBLE_QUOTED_VARIABLE_RE =
  /(?<![\w-])(?:export|env|-e|--env|--build-arg)[\s=]+"(?<key>[^\s="'\\]+)=(?<value>(?:[^"\\]|\\.)+)/gsu;

const SINGLE_QUOTED_VARIABLE_RE =
  /(?<![\w-])(?:export|env|-e|--env|--build-arg)[\s=]+'(?<key>[^\s="'\\]+)=(?<value>[^']+)/gu;

// A Dockerfile also writes credential files, with `echo` or a heredoc: JSON
// such as `~/.docker/config.json`, XML such as Maven's `settings.xml`, and
// `key = value` lines such as `~/.aws/credentials`.
const JSON_PAIR_RE = /"(?<key>[\w.-]+)"\s*:\s*"(?<value>(?:[^"\\]|\\.)+)/gsu;

// The closing tag tells an element from the files that a command reads and
// writes, as in `cmd <token >file </dev/null`. In a `sed` script it is written
// as `<\/token>`. The text can stand beside a comment or in CDATA sections. A few
// of them at most, because a tag inside of one reads those behind it.
const XML_COMMENT = String.raw`<!--(?:(?!-->|<!--)[\s\S])*-->`;
const CDATA_TEXT = String.raw`(?:(?!\]\]>|<!\[CDATA\[)[\s\S])*`;
const CDATA = String.raw`<!\[CDATA\[${CDATA_TEXT}\]\]>`;
const XML_TEXT = String.raw`[^<]*(?:(?:${XML_COMMENT}|${CDATA})[^<]*){0,4}`;
const XML_TAG = String.raw`<(?<name>(?:[\w.-]+:)?(?<key>[\w.-]+))(?:\s[^<>]*)?>`;
const XML_VALUE = String.raw`(?<value>${XML_TEXT})(?=<\\*/\k<name>\s*>)`;

// A match takes the opening tag alone, because a comment or a CDATA section in the
// text can hold an element too.
const XML_ELEMENT_RE = new RegExp(`${XML_TAG}(?=${XML_VALUE})`, "gu");

// The value of a setting is the rest of its line or of its string. Among the
// words of a command it is one word, as in `echo token = <value>; exit`.
const SETTING_LINE_RE =
  /^[ \t]*(?:[#;][ \t]*)?(?<key>\w[\w.-]*)[ \t]+=(?!=)[ \t]*(?<value>\S[^\r\n]*)/gmu;

const QUOTED_SETTING_RE =
  /(?<open>["'])[ \t]*(?<key>\w[\w.-]*)[ \t]+=(?!=)[ \t]*(?<value>(?:(?!\k<open>)[^\r\n])+)/gu;

const SETTING_WORDS_RE = /(?<=[ \t])(?<key>\w[\w.-]*)[ \t]+=(?!=)[ \t]*/gu;
const SETTING_WORD_RE = /"(?:[^"\\]|\\.)*"|'[^']*'|(?:[^\s;&|"'\\]|\\.)+/suy;

// `machine <host> login <name> password <value>` in `~/.netrc`, where the
// password can stand on a line of its own.
const NETRC_RE = /(?<![\w-])login\s+\S+\s+password\s+(?<value>[^\s"']+)/gu;

const NETRC_LINE_RE = /^[ \t]*password[ \t]+(?<value>[^\s"']+)(?=[ \t]*$)/gmu;

// A header such as `-----BEGIN PGP PRIVATE KEY BLOCK-----` stays far below the
// limits. They keep a line that repeats `PRIVATE KEY` from being read over and
// over.
const PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,40}-----\s*(?<value>(?:(?!-----)[\s\S])+)/gu;

// A line of a key has 64 characters or more. A path seldom has as many without a
// dot, a dash or an underscore.
const LONG_WORD_RE = /(?<![\w+/.-])[A-Za-z\d+/]{48,}(?![\w+/.-])/gu;

const COMMENT_START_RE = /[ \t]#/u;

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

type Groups = Partial<Record<string, string>>;

const isUserCredential = (value: string): boolean => {
  const unquoted = value.replaceAll(QUOTE_EDGES_RE, "");

  return unquoted.includes(":") && !UID_GID_RE.test(unquoted);
};

// A `Cookie` header only counts inside a quoted shell string. A YAML mapping
// line such as `cookie: enabled` is read as a secret field alone.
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
const withoutComment = (value: string): string => {
  const comment = value.search(COMMENT_START_RE);

  return comment === -1 ? value : value.slice(0, comment);
};

const isSecretMapping = ({ key = "", sep = "", value = "" }: Groups): boolean =>
  isSecretField(key, sep) && isLiteralCredential(withoutComment(value));

// A string in single quotes ends for a variable and goes on behind it, as in
// `'{"auth":"'"$AUTH"'"}'`. A value there can be the quote alone.
const VARIABLE = String.raw`\$(?:\w+|\{\w+\}|\([^()]*\))`;

const VARIABLE_BETWEEN_STRINGS_RE = new RegExp(
  String.raw`^(?:[\\"']*["'])?(?:${VARIABLE}[\\"']*)?$`,
  "u"
);

const isFileSecret = (value: string): boolean =>
  isMaskedSecretValue(value) && !VARIABLE_BETWEEN_STRINGS_RE.test(value);

const isSecretSetting = ({ key = "", value = "" }: Groups): boolean =>
  looksSecret(key) && isFileSecret(withoutComment(value).trimEnd());

// What looks like a comment inside a CDATA section is text.
const XML_MARKS_RE = new RegExp(
  String.raw`${XML_COMMENT}|<!\[CDATA\[(?<text>${CDATA_TEXT})\]\]>`,
  "gu"
);

const isSecretElement = ({ key = "", value = "" }: Groups): boolean =>
  looksSecret(key) &&
  isFileSecret(value.replaceAll(XML_MARKS_RE, "$<text>").trim());

const isSecretEnv = ({ key = "", value = "" }: Groups): boolean =>
  looksSecret(key) && isMaskedSecretValue(value.trimEnd());

const isSecretName = ({ flag = "", key = flag }: Groups): boolean =>
  looksSecret(key);

// Docker names two tokens in one word each.
const DOCKER_TOKEN_RE = /^(?:identity|registry)token$/u;

const isSecretJson = ({ key = "", value = "" }: Groups): boolean =>
  (looksSecret(key) || DOCKER_TOKEN_RE.test(key)) && isFileSecret(value);

// The value of `password = '"$PW"'` is no `=`.
const isNetrcSecret = ({ value = "" }: Groups): boolean =>
  value !== "=" && isFileSecret(value);

// A checksum has letters of one case.
const isKeyLine = (word: string): boolean =>
  /\d/u.test(word) &&
  word !== word.toLowerCase() &&
  word !== word.toUpperCase();

const holdsKeyLine = ({ value = "" }: Groups): boolean =>
  findMatches(value, LONG_WORD_RE).some(([word]) => isKeyLine(word));

// For a pattern whose match ends with its `value` group.
const findValues =
  (
    regex: RegExp,
    isSecret: (groups: Groups) => boolean = () => true
  ): FindSpans =>
  (text) =>
    findMatches(text, regex).flatMap((match) => {
      const groups = match.groups ?? {};
      const end = match.index + match[0].length;

      return isSecret(groups)
        ? [{ end, start: end - (groups.value?.length ?? 0) }]
        : [];
    });

const findElements: FindSpans = (text) =>
  findMatches(text, XML_ELEMENT_RE).flatMap(
    ({ 0: tag, groups = {}, index }) => {
      const start = index + tag.length;

      return isSecretElement(groups)
        ? [{ end: start + groups.value.length, start }]
        : [];
    }
  );

const findUserinfo = (text: string): Span[] =>
  findMatches(text, URL_USERINFO_RE).map((match) => {
    const end = match.index + match[0].length - "@".length;

    return { end, start: end - (match.groups?.userinfo.length ?? 0) };
  });

// A URL between two quotes of a kind counts as a string of its own, also when the
// first of them closes a string, as in `don't use 'https://<url>' yet`. Between two empty
// strings, as in `''https://<url>''b`, it is a part of a longer word.
const findQueries =
  (isInQuotes: boolean): FindSpans =>
  (text) =>
    findMatches(text, URL_RE).flatMap(({ 0: url, index }) => {
      const query = url.indexOf("?") + 1;
      const end = index + url.length;

      const isQuoted =
        isQuote(text[end]) &&
        text[end] === text[index - 1] &&
        !(text[end] === text[end + 1] && text[end] === text[index - 2]);

      return query === 0 || query === url.length || isQuoted !== isInQuotes
        ? []
        : [{ end, start: index + query }];
    });

// For a pattern that ends where a shell value starts. A value in quotes can
// hold a command with flags of its own. Any other value is read once, as in
// `-u=-u=-u=`.
const findShellValues =
  (
    lead: RegExp,
    isSecretLead: (groups: Groups) => boolean = () => true,
    readValue: ReadValue = readShellValue
  ) =>
  (text: string): Span[] => {
    let read = 0;

    return findMatches(text, lead).flatMap((match) => {
      if (match.index < read || !isSecretLead(match.groups ?? {})) {
        return [];
      }

      const start = match.index + match[0].length;
      const end = start + readValue(text, start).length;

      read = isQuote(text[start]) ? read : end;

      return [{ end, start }];
    });
  };

// A list of pairs parts them with a comma, and `H=token=,region=eu` holds an
// empty token. At the start of a word a comma belongs to the value, as in
// `DB_PASSWORD=,ab=`.
const LIST_SIGNS: ReadonlySet<string | undefined> = new Set(["=", ","]);
const NEXT_PAIR_RE = /,+(?:[^\s=;&|,]+=|\s|$)/uy;

const isEmptyInList = (text: string, key: number, value: number): boolean =>
  LIST_SIGNS.has(text[key - 1]) && readAt(NEXT_PAIR_RE, text, value) !== "";

// Under a key that is not a secret, only a quoted value is read, for the
// `key=value` words it may hold. A chain such as `a=b=c=d` is scanned once.
const findAssignedValues = (
  text: string,
  { key: keyRegex, quoted, readValue }: AssignmentForm,
  from = 0
): Span[] => {
  let read = 0;

  return findMatches(text, keyRegex).flatMap((match) => {
    if (match.index < read) {
      return [];
    }

    const start = match.index + match[0].length;

    const isSecret =
      looksSecret((match.groups?.key ?? "").replaceAll(QUOTING_RE, "")) &&
      !isEmptyInList(text, match.index, start);

    const value = isSecret
      ? readValue(text, start)
      : readAt(quoted, text, start);

    read = start + value.length;

    const inside =
      isQuote(value.at(0)) && value.at(0) === value.at(-1)
        ? [QUOTED_ASSIGNMENT, SHELL_ASSIGNMENT].flatMap((form) =>
            findAssignedValues(value.slice(1, -1), form, from + start + 1)
          )
        : [];

    return isSecret
      ? [{ end: from + read, start: from + start }, ...inside]
      : inside;
  });
};

// A backslash in an ENV, ARG or LABEL is text when the file sets a backtick, so
// `findEnvInstructionSecrets` alone reads those lines then. In small letters,
// `env` can be a command in a heredoc, which that function leaves out.
const withoutPairs = (
  text: string,
  escapeCharacter: EscapeCharacter
): string =>
  escapeCharacter === "`" ? text.replaceAll(PAIRS_RE, hideValue) : text;

// The finders of values that can hold pairs and that end at a quote. Such a pair
// is hidden with them, and a value of its own would take the quote along.
const PAIR_HOLDERS: readonly FindSpans[] = [
  findQueries(true),
  findQueries(false),
  findValues(ATTACHED_USER_RE, ({ value = "" }) => isUserCredential(value)),
  findValues(HEADER_RE, isSecretHeader),
  findValues(ESCAPED_HEADER_RE, isSecretHeader),
];

const findAssignments: FindSpans = (text, escapeCharacter) => {
  const held = PAIR_HOLDERS.flatMap((find) => find(text, escapeCharacter));
  const rest = hideSpans(text, held);

  return findAssignedValues(
    withoutPairs(rest, escapeCharacter),
    SHELL_ASSIGNMENT
  );
};

const isConfigSetKey = (word: string): boolean =>
  !(word.startsWith("-") || word.includes("=")) && looksSecret(word);

// Each lead reads a bounded number of words, and a quoted word ends at the
// next quote of its kind, so the whole pass stays linear in the text.
const findConfigSetValue = (text: string, from: number): Span[] => {
  const spans: Span[] = [];
  let afterKey = false;

  CONFIG_SET_WORD_RE.lastIndex = from;

  for (let count = 0; count < CONFIG_SET_WORD_LIMIT; count += 1) {
    const word = CONFIG_SET_WORD_RE.exec(text)?.groups?.word;

    if (word === undefined) {
      break;
    }

    if (afterKey && !word.startsWith("-")) {
      const wordEnd = CONFIG_SET_WORD_RE.lastIndex;
      const start = wordEnd - word.length;
      const end = start + readShellValue(text, start).length;

      spans.push({ end: Math.max(end, wordEnd), start });
    }

    afterKey = isConfigSetKey(word) || (afterKey && word === END_OF_OPTIONS);
  }

  return spans;
};

const findConfigSetValues: FindSpans = (text) =>
  findMatches(text, CONFIG_SET_LEAD_RE).flatMap((lead) =>
    findConfigSetValue(text, lead.index + lead[0].length)
  );

const isAttachedTo = (flag: string | undefined, word: string): boolean =>
  flag !== undefined && word.startsWith(flag) && word.length > flag.length;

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

const restOfWord = (text: string, from: number): number =>
  from + readAt(REST_OF_WORD_RE, text, from).length;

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

  const closed = readAt(
    quote === '"' ? REST_OF_DOUBLE_QUOTED_RE : REST_OF_SINGLE_QUOTED_RE,
    text,
    start + 1
  );

  return closed === "" ? wordEnd : restOfWord(text, start + 1 + closed.length);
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

// Like `findConfigSetValue`, each lead reads a bounded number of words.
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

      return end > start && text[start] !== "-" ? [{ end, start }] : [];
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

export const moveSpans = (spans: readonly Span[], by: number): Span[] =>
  spans.map(({ end, start }) => ({ end: by + end, start: by + start }));

// What is left of a text without its gaps, and where each character was.
interface Joined {
  joined: string;
  places: readonly number[];
}

const omit = (text: string, gaps: Iterable<Span>): Joined => {
  const places: number[] = [];
  const parts: string[] = [];
  let from = 0;

  const keep = (end: number) => {
    parts.push(text.slice(from, end));

    for (let index = from; index < end; index += 1) {
      places.push(index);
    }
  };

  for (const { end, start } of gaps) {
    keep(start);
    from = end;
  }

  keep(text.length);

  return { joined: parts.join(""), places };
};

const omitMatches = (text: string, regex: RegExp): Joined =>
  omit(
    text,
    findMatches(text, regex).map(({ 0: gap, index }) => ({
      end: index + gap.length,
      start: index,
    }))
  );

// The spans of a joined text at the places they had before.
const placeSpans = (
  spans: readonly Span[],
  places: readonly number[]
): Span[] =>
  spans.map(({ end, start }) => ({
    end: places[end - 1] + 1,
    start: places[start],
  }));

// The last of the strings that starts at `place` or before it.
const findStringAt = (
  strings: readonly Span[],
  place: number
): Span | undefined => {
  let low = 0;
  let high = strings.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);

    if (strings[middle].start <= place) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return strings[low - 1];
};

// The passwords of the `user:<value>` entries in a text.
const findEntryPasswords = (
  text: string,
  isSecret: (value: string) => boolean
): Span[] =>
  findMatches(text, CHPASSWD_ENTRY_RE).flatMap(({ 0: entry, index }) => {
    const colon = entry.indexOf(":");
    const isEntry = CHPASSWD_USER_RE.test(entry.slice(0, Math.max(colon, 0)));

    return isEntry && isSecret(entry.slice(colon + 1))
      ? [{ end: index + entry.length, start: index + colon + 1 }]
      : [];
  });

const BLANK_RE = /[ \t]/u;
const BACKSLASH_RE = /\\/u;
const WORD_CHARACTER_RE = /[^\s;&|]/u;

// The place in front of the characters before `end` that the pattern matches.
const skipBack = (text: string, end: number, character: RegExp): number => {
  let place = end;

  while (place > 0 && character.test(text[place - 1])) {
    place -= 1;
  }

  return place;
};

const isEscaped = (text: string, place: number): boolean =>
  (place - skipBack(text, place, BACKSLASH_RE)) % 2 === 1;

const isPlainQuote = (text: string, place: number): boolean =>
  isQuote(text[place]) && !isEscaped(text, place);

// Where the string opens that the quote at `close` closes. A quote without a
// partner is a character of its word.
const findOpening = (text: string, close: number): number => {
  let opening = close;

  do {
    opening = text.lastIndexOf(text[close], opening - 1);
  } while (opening > 0 && isEscaped(text, opening));

  return opening === -1 ? close : opening;
};

// Where the word that ends at `end` starts, given the strings of the text. Inside
// of a string or behind an odd quote no word ends.
const findWordStart = (
  text: string,
  strings: readonly Span[],
  end: number
): number => {
  let start = end;
  let string = findStringAt(strings, start - 1);
  const last = string?.end ?? 0;

  if (last > end || (last < end && isPlainQuote(text, end - 1))) {
    return end;
  }

  while (
    start > 0 &&
    (string?.end === start || WORD_CHARACTER_RE.test(text[start - 1]))
  ) {
    start = string?.end === start ? string.start : start - 1;
    string = findStringAt(strings, start - 1);
  }

  return start;
};

// The same for a word that is read from its end, so an odd quote further left
// changes nothing.
const findWordStartBackwards = (text: string, end: number): number => {
  let start = end;

  while (
    start > 0 &&
    (WORD_CHARACTER_RE.test(text[start - 1]) || isEscaped(text, start - 1))
  ) {
    start -= 1;

    if (isPlainQuote(text, start)) {
      start = findOpening(text, start);
    }
  }

  return start;
};

// A variable, or the output of a command. In a script that stands in a string,
// `sh -c "echo root:\"\$PW\" | chpasswd"`, its marks are part of the value.
const MARKED_REFERENCE_RE = /^[\\"']*\$(?:\w+|\{\w+\}|\([^()]*\))[\\"']*$/u;

const isWordSecret = (value: string): boolean =>
  isMaskedSecretValue(value) && !MARKED_REFERENCE_RE.test(value);

// The passwords in a word, as a shell reads it. A password that opens in the string
// of its user name ends in front of a closing quote.
const findWordPasswords = (
  text: string,
  { end, start: from }: Span
): Span[] => {
  const word = text.slice(from, end);

  const strings = findShellStrings(word).filter(({ start }) =>
    isQuote(word[start])
  );

  const { joined, places } = omit(
    word,
    strings.flatMap((string) => [
      { end: string.start + 1, start: string.start },
      { end: string.end, start: string.end - 1 },
    ])
  );

  const passwords = findEntryPasswords(joined, isWordSecret).map((password) => {
    const start = places[password.start - 1] + 1;
    const isInString = (findStringAt(strings, start - 1)?.end ?? 0) > start;

    return {
      end: isInString
        ? places[password.end - 1] + 1
        : (places[password.end] ?? word.length),
      start,
    };
  });

  return moveSpans(passwords, from);
};

// The passwords in front of the quote at `close`. In a script that stands in a
// string itself, a backslash stands in front of each quote, and what lies between
// two of them can hold blanks. Where a text is read line by line, the string can
// open in an earlier line.
const findQuotedPasswords = (text: string, close: number): Span[] => {
  const from = text.lastIndexOf(text[close], close - 1) + 1;
  const accounts = text.slice(from, close);

  const isOpen = isEscaped(text, close)
    ? from > 0 && accounts.includes(":")
    : findOpening(text, close) === close;

  const end = isOpen ? skipBack(text, close, BACKSLASH_RE) : close + 1;

  return [
    ...moveSpans(findEntryPasswords(accounts, isMaskedSecretValue), from),
    ...findWordPasswords(text, {
      end,
      start: findWordStartBackwards(text, end),
    }),
  ];
};

// The word in front of the pipe is read both ways. Only from the left, the last
// quote of `root:'<value>\'` closes a string.
const findChpasswdValues = (text: string): Span[] => {
  const strings = findShellStrings(text);

  return findMatches(text, CHPASSWD_PIPE_RE).flatMap(({ index: pipe }) => {
    const end = skipBack(text, pipe, BLANK_RE);

    return [
      ...findWordPasswords(text, {
        end,
        start: findWordStart(text, strings, end),
      }),
      ...(isQuote(text[end - 1])
        ? findQuotedPasswords(text, end - 1)
        : findWordPasswords(text, {
            end,
            start: findWordStartBackwards(text, end),
          })),
    ];
  });
};

const findCommandPasswords: FindSpans = (text) =>
  PASSWORD_COMMAND_RE.test(text)
    ? PASSWORD_ARGUMENTS.flatMap((argument) =>
        findMatches(text, argument.lead).flatMap((lead) =>
          findPasswordArgument(text, lead.index + lead[0].length, argument)
        )
      )
    : [];

// What follows a value. A password can start with one of the characters that
// separate pairs, so these end a value only in front of the next pair or at the
// end.
const VALUE_END_RE = /^(?:\s|$|[;&|,]+(?:[^\s=;&|,]+=|\s|$))/u;

// An empty text or a variable in quotes.
const QUOTED_REFERENCE_RE =
  /^(?<outer>[\\`]?["'])(?<inner>["']?)(?:\$\{?\w+\}?)?\k<inner>\k<outer>/u;

// The first quote closes the text around the pair, as in `"password="$X`.
const REFERENCE_BEHIND_QUOTE_RE = /^["']+(?:\$\{?\w+\}?["']*)?$/u;

// `${X:-ab}` at the start of a value holds a literal, whatever follows it. The
// end of a long one lies behind the text that is judged.
const OPENING_DEFAULT_RE = /^(?:[\\`"']*\$\{\w+:?-)+(?<text>[^}]*)/u;

const isLiteral = (value: string): boolean =>
  isMaskedSecretValue(value) ||
  isMaskedSecretValue(OPENING_DEFAULT_RE.exec(value)?.groups?.text ?? "");

const holdsSecret = (value: string): boolean => {
  const rest = value.replace(QUOTED_REFERENCE_RE, "");

  return (
    !(VALUE_END_RE.test(rest) || REFERENCE_BEHIND_QUOTE_RE.test(value)) &&
    isLiteral(value)
  );
};

const holdsShellSecret = (value: string): boolean =>
  value.startsWith(",") ? isLiteral(value) : holdsSecret(value);

// `find` gives the places where a secret can be, and `isSecret` judges the
// value there. Without it, each place holds a secret. `needs` is a text that
// every match of the finder holds. Most texts hold few of them, so most scans
// end here.
interface Finder {
  find: FindSpans;
  isSecret?: (value: string) => boolean;
  needs: string;
}

const COMMAND_FINDERS: readonly Finder[] = [
  {
    find: findShellValues(USER_FLAG_RE),
    isSecret: isUserCredential,
    needs: "-",
  },
  {
    find: findValues(ATTACHED_USER_RE),
    isSecret: isUserCredential,
    needs: "-u",
  },
  {
    find: findAssignments,
    isSecret: holdsShellSecret,
    needs: "=",
  },
  {
    find: findShellValues(SPACED_FLAG_RE, isSecretName),
    isSecret: isMaskedSecretValue,
    needs: "-",
  },
  {
    find: findShellValues(SETTING_WORDS_RE, isSecretName, (text, start) =>
      readAt(SETTING_WORD_RE, text, start)
    ),
    isSecret: isMaskedSecretValue,
    needs: "=",
  },
  {
    find: findConfigSetValues,
    isSecret: isMaskedSecretValue,
    needs: "set",
  },
  { find: findCommandPasswords, isSecret: isMaskedSecretValue, needs: "" },
];

const SHELL_FINDERS: readonly Finder[] = [
  ...COMMAND_FINDERS,
  { find: findQueries(false), needs: "?" },
];

// The last line of a string can hold a setting, as in `echo "[default]\n\` above
// `aws_secret_access_key = <value>" > ~/.aws/credentials`. The command goes on
// behind that string.
const findSettingsInCommand: FindSpans = (text) => {
  const settings = findMatches(text, SETTING_LINE_RE).filter(({ groups }) =>
    looksSecret(groups?.key ?? "")
  );

  const strings = settings.length === 0 ? [] : findShellStrings(text);

  return settings.flatMap(({ 0: setting, groups, index }) => {
    const lineEnd = index + setting.length;
    const start = lineEnd - (groups?.value.length ?? 0);
    const string = findStringAt(strings, start - 1);

    const end =
      string !== undefined && string.end > start
        ? Math.min(string.end - 1, lineEnd)
        : lineEnd;

    return isSecretSetting({ ...groups, value: text.slice(start, end) })
      ? [{ end, start }]
      : [];
  });
};

// Most texts hold no pair of a connection string.
const PAIR_HINT_RE = /(?:pass|passw(?:or)?d|pwd|secret|token|key)=/iu;

// `DSN=Pwd=<value>` holds a pair behind a name of its own. The finder of pairs wants a
// blank there.
const NAME_BEFORE_PAIR_RE = /(?<=[\w.-])=(?=[\w.-]{1,64}=)/gu;

const PAIR_NAME_RE = /(?<name>[\w.-]{1,64})=["']?$/u;
const VALUE_OPENING_RE = /[=:][ \t]*$/u;
const MAX_PAIR_OPENING = 80;

// `MAX_TOKEN=4096` is a number of tokens.
const TOKEN_NAME_RE = /token$/iu;

// The words behind a value up to the next pair, as `b` in `Pwd=a b;Server=db`.
const REST_OF_PAIR_RE = /(?:[ \t]+(?![\w.-]+[ \t]*=)[^\s;"']+)*/uy;

const restOfPair = (text: string, end: number): number =>
  end + readAt(REST_OF_PAIR_RE, text, end).length;

// The pairs of a connection string in a command, or in a string that `isValue` says is
// the value of a name. A blank ends a value there, unless a `;` or the end of that
// string comes first. A pair with the name of a secret variable is found with the
// other assignments, up to a blank.
const findStringPairs = (text: string, isValue: boolean): Span[] =>
  findPairs(text.replaceAll(NAME_BEFORE_PAIR_RE, " ")).flatMap((pair) => {
    const before = text.slice(
      Math.max(0, pair.start - MAX_PAIR_OPENING),
      pair.start
    );

    const opening = PAIR_NAME_RE.exec(before);
    const name = opening?.groups?.name ?? "";
    const lead = before.slice(0, opening?.index);

    const last =
      lead === "" || VALUE_OPENING_RE.test(lead)
        ? restOfPair(text, pair.end)
        : pair.end;

    const isClosed = (at: number): boolean =>
      text[at] === ";" || (isValue && at === text.length);

    const end = isClosed(last) ? last : pair.end;

    const isKept = looksSecret(name)
      ? isClosed(end)
      : !TOKEN_NAME_RE.test(name);

    return isKept ? [{ end, start: pair.start }] : [];
  });

const VARIABLE_REFERENCE_RE = /\$(?:\w+|\{\w+\}|\([^()]*\))/gu;

const hasOwnText = (value: string): boolean =>
  /[\p{L}\p{N}]/u.test(value.replaceAll(VARIABLE_REFERENCE_RE, ""));

const WORD_RE = /[^\s"'`]+/gu;
const NAME_OF_WORD_RE = /^-{0,2}[\w.-]+=/u;

// `app:<value>@tcp(db)/app` and its like are one word.
const findConnectionWords = (text: string): Span[] =>
  findMatches(text, WORD_RE).flatMap(({ 0: word, index }) => {
    const start = NAME_OF_WORD_RE.exec(word)?.[0].length ?? 0;

    return word.includes("@")
      ? moveSpans(findConnectionSecrets("", word.slice(start)), index + start)
      : [];
  });

const findPairStrings = (text: string): Span[] => {
  if (!PAIR_HINT_RE.test(text)) {
    return [];
  }

  const strings = findShellStrings(text).filter(({ start }) =>
    isQuote(text[start])
  );

  const outside = replaceSpans(text, strings, (string) =>
    string.replaceAll(NOT_A_LINE_BREAK_RE, " ")
  );

  return [
    ...findStringPairs(outside, false),
    ...strings.flatMap(({ end, start }) =>
      moveSpans(
        findStringPairs(
          text.slice(start + 1, end - 1),
          VALUE_OPENING_RE.test(text.slice(Math.max(0, start - 2), start))
        ),
        start + 1
      )
    ),
  ];
};

const findConnectionStrings: FindSpans = (text) =>
  [...findPairStrings(text), ...findConnectionWords(text)].filter(
    ({ end, start }) => hasOwnText(text.slice(start, end))
  );

// A user name or a password with a blank, which ends a URL among other words.
const LOOSE_USERINFO_RE = /^["']?[a-z][\w+.-]*:\/\/(?<userinfo>[^/?#\n]*)@/iu;

/**
 * The secrets of a value that is known to be one text. No blank ends a password in it,
 * in front of the next pair or the host.
 */
export const findSpacedSecrets = (
  value: string,
  secrets: readonly Span[] = findConnectionSecrets("", value)
): Span[] => {
  const url = LOOSE_USERINFO_RE.exec(value);
  const userinfo = url?.groups?.userinfo ?? "";
  const end = (url?.[0].length ?? 0) - "@".length;

  return [
    ...secrets.map((secret) => ({
      end: restOfPair(value, secret.end),
      start: secret.start,
    })),
    ...(userinfo.includes(":") && WHITESPACE_RE.test(userinfo)
      ? [{ end, start: end - userinfo.length }]
      : []),
  ];
};

const TEXT_FINDERS: readonly Finder[] = [
  { find: findConnectionStrings, needs: "" },
  { find: findQueries(true), needs: "?" },
  { find: findValues(DOUBLE_QUOTED_VARIABLE_RE, isSecretEnv), needs: '"' },
  { find: findValues(SINGLE_QUOTED_VARIABLE_RE, isSecretEnv), needs: "'" },
  { find: findValues(HEADER_RE, isSecretHeader), needs: ":" },
  { find: findValues(ESCAPED_HEADER_RE, isSecretHeader), needs: ":" },
  { find: findValues(ENV_SPACE_FORM_RE, isSecretEnv), needs: "" },
  { find: findValues(MAPPING_LINE_RE, isSecretMapping), needs: ":" },
  { find: findProviderTokens, needs: "" },
  { find: findChpasswdValues, needs: "chpasswd" },
  { find: findValues(JSON_PAIR_RE, isSecretJson), needs: '"' },
  { find: findElements, needs: "<" },
  { find: findSettingsInCommand, needs: "=" },
  { find: findValues(QUOTED_SETTING_RE, isSecretSetting), needs: "=" },
  { find: findValues(NETRC_RE, isNetrcSecret), needs: "password" },
  { find: findValues(NETRC_LINE_RE, isNetrcSecret), needs: "password" },
  { find: findValues(PRIVATE_KEY_RE, holdsKeyLine), needs: "PRIVATE KEY" },
];

const findWith = (
  finders: readonly Finder[],
  text: string,
  escapeCharacter: EscapeCharacter,
  valueAt = ({ end, start }: Span): string => text.slice(start, end)
): Span[] =>
  finders.flatMap(({ find, isSecret, needs }) => {
    const spans = text.includes(needs) ? find(text, escapeCharacter) : [];

    return isSecret === undefined
      ? spans
      : spans.filter((span) => isSecret(valueAt(span)));
  });

const SHELL_WORD_RE =
  /(?:[^\t\n ;&|()<>`"'\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")*/suy;

const VARIABLES_RE = /(?:"?\$(?:\w+|\{\w+\})"?)*/uy;

// How far past its end a value is read to judge it. A word can hold many.
const JUDGED_LENGTH = 1000;

// The string that a value touches or cuts with its end. A value that starts in
// a string has none, because it ends where that string does.
const findStringAtEnd = (
  strings: readonly Span[],
  { end, start }: Span
): Span | undefined => {
  const around = findStringAt(strings, start - 1);
  const last = findStringAt(strings, end);
  const isInString = around !== undefined && around.end > start;
  const isAtEnd = last !== undefined && last.start >= start && last.end >= end;

  return isAtEnd && !isInString ? last : undefined;
};

// A word of several parts that a shell fills in, with nothing but marks around
// them, as in `"$A"-"$(cat b)"`. An escaped `$` names no variable.
const PARTS = String.raw`(?=[^"']*(?:"[^"]*"|'[^']*')[\s\S])`;
const MARK = String.raw`[^$\\\p{L}\p{N}_]`;
const REFERENCE = String.raw`\$(?:\w+|\{\w+\}|\([^()]*\))`;

const JOINED_REFERENCES_RE = new RegExp(
  `^${PARTS}${MARK}*${REFERENCE}(?:${MARK}|${REFERENCE})*$`,
  "u"
);

// A shell joins what touches, so `me:"two words"` is one word, and so is
// `"two "'words'`. A value that ends in a string or beside one goes on to the
// end of its word, unless only variables follow.
const findCommandSecrets: FindSpans = (text, escapeCharacter) => {
  const command = withoutPairs(text, escapeCharacter);
  let strings: readonly Span[] | undefined;
  let word: Span = { end: 0, start: 0 };

  const readWord = (
    value: Span,
    isSecret: (value: string) => boolean
  ): Span[] => {
    strings ??= findShellStrings(command);

    const { end, start } = value;
    const isFound = isSecret(text.slice(start, end));
    const string = findStringAtEnd(strings, value);

    // The values of one word share its end.
    if (
      string !== undefined &&
      !(string.start >= word.start && string.start < word.end)
    ) {
      const rest = readAt(SHELL_WORD_RE, command, string.start);
      word = { end: string.start + rest.length, start: string.start };
    }

    if (
      string === undefined ||
      end + readAt(VARIABLES_RE, command, end).length === word.end
    ) {
      return isFound ? [value] : [];
    }

    const more = text.slice(start, Math.min(word.end, end + JUDGED_LENGTH));

    return isFound || isSecret(more) ? [{ end: word.end, start }] : [];
  };

  return SHELL_FINDERS.flatMap(({ find, isSecret, needs }) => {
    const values = text.includes(needs) ? find(text, escapeCharacter) : [];

    const spans = values.flatMap((value) =>
      readWord(value, isSecret ?? (() => true))
    );

    return isSecret === undefined
      ? spans
      : spans.filter(
          ({ end, start }) =>
            end - start > JUDGED_LENGTH ||
            !JOINED_REFERENCES_RE.test(text.slice(start, end))
        );
  });
};

// The password of a URL may hold a quote or a `;`, which would end the URL
// or the word for the finders after it, so they read the text without it.
const findPlainSecrets: FindSpans = (text, escapeCharacter) => {
  const userinfo = findUserinfo(text);
  const rest = hideSpans(text, userinfo);

  return [
    ...userinfo,
    ...findCommandSecrets(rest, escapeCharacter),
    ...findWith(TEXT_FINDERS, rest, escapeCharacter),
  ];
};

const ESCAPED_BY_BACKTICK_RE = /`./gsu;

// Reads each command of a text by itself. The quotes of `"$(curl "<url>" -o f)"`
// pair up wrongly in the text as a whole.
const inEachCommand =
  (find: FindSpans): FindSpans =>
  (text, escapeCharacter) => {
    const commands = findQuotedCommands(
      escapeCharacter === "`"
        ? text.replaceAll(ESCAPED_BY_BACKTICK_RE, (escaped) =>
            "_".repeat(escaped.length)
          )
        : text
    );

    return commands.length === 1
      ? find(text, escapeCharacter)
      : commands.flatMap(({ end, inner, start }) => {
          const { joined, places } = omit(
            text.slice(start, end),
            moveSpans(inner, -start)
          );

          return moveSpans(
            placeSpans(find(joined, escapeCharacter), places),
            start
          );
        });
  };

const findSecrets = inEachCommand(findPlainSecrets);

const NOT_IN_A_WORD_RE = /[\s;&|()<>"'`\\]/gu;

// `sh -c <script>`, and the healthcheck form `CMD-SHELL <script>`.
const SCRIPT_FLAG_RE = /^(?:-\w*c|-command|\/c|cmd-shell)$/iu;
const SCRIPT_RE = /[\s;&|]|\\[nrt]/u;

// An argument as one word of a command line, as long as the argument, so a
// secret found in the word has the same place in the argument. A script is
// text with words of its own and is read apart.
const asWord = (argument: string, previous = ""): string =>
  SCRIPT_FLAG_RE.test(previous) && SCRIPT_RE.test(argument)
    ? "_".repeat(argument.length)
    : argument.replaceAll(NOT_IN_A_WORD_RE, "_");

// An empty argument is a word too. Without one, the argument after it would
// be read as the value of the flag before it.
const EMPTY_WORD = '""';

// Splits the secrets found in `words.join(" ")` by the word that holds each.
const splitByWord = (
  words: readonly string[],
  secrets: readonly Span[]
): Span[][] => {
  const ordered = inOrder(secrets);
  let from = 0;
  let position = 0;

  return words.map((word) => {
    const inside: Span[] = [];
    const wordEnd = from + word.length;

    while (position < ordered.length && ordered[position].start < wordEnd) {
      const { end, start } = ordered[position];

      inside.push({ end: Math.min(end, wordEnd) - from, start: start - from });
      position += 1;
    }

    from = wordEnd + 1;

    return inside;
  });
};

const FIRST_WORD_RE = /\w+(?=[\s;&|])/uy;
const SEPARATORS_RE = /^[;&|]+(?=[^\s;&|])/u;
const SCRIPT_START_RE = /(?:^| )[A-Za-z_]\w*=$/u;

// The text that tells whether an argument holds a secret. `words` is the text
// with each argument as one word. `KEY=yes exec app` can be a script, and then
// the value of the key is a switch. Behind a flag, as in `--user=John Doe:<value>`,
// all of it is the value. A separator ends an empty value in
// `dsn=host=db;password=;user=me`, but behind the first `=` of an argument it is
// a part of the value.
const judgedValue = (
  text: string,
  words: string,
  { end, start }: Span
): string => {
  const value = text.slice(start, end);

  if (words[start - 1] !== "=") {
    return value;
  }

  const before = words.slice(words.lastIndexOf("=", start - 2) + 1, start);
  const isFirst = before.length === start || before.includes(" ");
  const isOfFlag = isFirst && !SCRIPT_START_RE.test(before);

  return (
    (isOfFlag ? "" : readAt(FIRST_WORD_RE, value, 0)) ||
    (isFirst ? value.replace(SEPARATORS_RE, "_") : value)
  );
};

/** The secrets in each argument of a command. */
export const findArgumentSecrets = (args: readonly string[]): Span[][] => {
  const written = args.map((argument) => argument || EMPTY_WORD).join(" ");

  const words = args.map(
    (argument, index) => asWord(argument, args[index - 1]) || EMPTY_WORD
  );

  const line = words.join(" ");

  return splitByWord(
    words,
    findWith(COMMAND_FINDERS, line, "\\", (value) =>
      judgedValue(written, line, value)
    )
  );
};

const EXEC_FORM_RE = /\[\s*["']/u;

const EXEC_FORM_START_RE = new RegExp(
  String.raw`${ARRAY_START}|\[\s*'(?:[^'$\x60]|\$(?!\())*'(?=\s*[,\]])`,
  "suy"
);

// An escaped character is a match of its own, so the scan does not start
// again at each escaped quote.
const EXEC_FORM_PART_RE = /\\.|"(?:[^"\\]|\\.)*"|'[^']*'|\S/gsu;
const ESCAPED_CHARACTER_RE = /\\(?<character>.)/gsu;

// `["login", "--password", "two words"]` is read as the words of a command
// line, at the same places in the text. An array holds strings with a comma
// between them. `[ "$A" = "b" ]` is a shell command and none.
const findExecFormSecrets = (text: string): Span[] => {
  if (!EXEC_FORM_RE.test(text)) {
    return [];
  }

  let expected: "comma" | "string" | null = null;
  let previous = "";

  const words = text.replaceAll(EXEC_FORM_PART_RE, (part, at: number) => {
    if (part === "," && expected === "comma") {
      expected = "string";

      return " ";
    }

    // A `;` ends the command, as in a shell.
    if (expected !== "string" || !isQuote(part[0]) || part.length === 1) {
      const isStart =
        part === "[" && readAt(EXEC_FORM_START_RE, text, at) !== "";

      expected = isStart ? "string" : null;
      previous = "";

      return ";".padEnd(part.length);
    }

    expected = "comma";

    // An empty argument is a word as it is.
    if (part.length === 2) {
      return part;
    }

    const argument = part.slice(1, -1);
    const word = asWord(argument, previous);

    previous = argument;

    return ` ${word} `;
  });

  return findWith(COMMAND_FINDERS, words, "\\", (value) =>
    judgedValue(text, words, value).replaceAll(
      ESCAPED_CHARACTER_RE,
      "$<character>"
    )
  );
};

const QUOTING_IN_STRING_RE = /["'\\]/u;

// `printf` and `echo` print `\n` as a line break and `\t` as a tab.
const PRINTED_ESCAPES = new Map([
  [String.raw`\n`, "\\\n"],
  [String.raw`\t`, "\\\t"],
]);

// An escaped `$` starts a command or a variable of the script that the string
// holds. In front of a word it stays, because `\$ecret` can be the password.
const ESCAPES_IN_DOUBLE_QUOTES_RE = /\\(?:["\\`nt]|\$(?=[({]))/gu;
const ESCAPES_IN_SINGLE_QUOTES_RE = /\\(?=[nt])[nt]|'(?:\\'|"'")'/gu;

// A string can hold a command with quotes of its own, as in
// `sh -c 'curl -u me:"two words"'`, or an array in JSON, or the lines of a
// file. It is read again by itself and without one level of escapes.
const findNestedSecrets = (
  text: string,
  find: (command: string) => Span[]
): Span[] =>
  findShellStrings(text, findCommandStringEnd).flatMap((string) => {
    const from = string.start + 1;
    const script = text.slice(from, string.end - 1);

    if (!QUOTING_IN_STRING_RE.test(script)) {
      return [];
    }

    const escapes =
      text[string.start] === "'"
        ? ESCAPES_IN_SINGLE_QUOTES_RE
        : ESCAPES_IN_DOUBLE_QUOTES_RE;

    // An escape stands for its last character.
    const marks = findMatches(script, escapes).map(({ 0: escaped, index }) => ({
      end: index + escaped.length - 1,
      start: index,
    }));

    const { joined, places } = omit(
      script.replaceAll(
        escapes,
        (escaped) => PRINTED_ESCAPES.get(escaped) ?? escaped
      ),
      marks
    );

    // The marks go with the character they escape.
    return find(joined).map(({ end, start }) => ({
      end: from + places[end - 1] + 1,
      start: from + (start === 0 ? 0 : places[start - 1] + 1),
    }));
  });

const findAllSecrets: FindSpans = inEachCommand((text, escapeCharacter) => [
  ...findPlainSecrets(text, escapeCharacter),
  ...findExecFormSecrets(text),
  ...findNestedSecrets(text, (command) => findAllSecrets(command, "\\")),
]);

// The text as BuildKit and a shell join it, with each continuation taken out.
const omitContinuations = (
  text: string,
  escapeCharacter: EscapeCharacter
): Joined => omitMatches(text, LINE_CONTINUATION_RE[escapeCharacter]);

// A key, a flag or a token that a line break splits is one word here.
const findJoinedSecrets: FindSpans = (text, escapeCharacter) => {
  const { joined, places } = omitContinuations(text, escapeCharacter);

  return placeSpans(findAllSecrets(joined, escapeCharacter), places);
};

/**
 * The secrets in a text. A continued line is read three ways: line by line,
 * joined, and with each continuation as a blank, for a break that its author
 * took for a space. The escape character is a blank in the first, so it is
 * never read as a value.
 */
export const findTextSecrets = (
  text: string,
  escapeCharacter: EscapeCharacter = "\\"
): Span[] => {
  const continuation = LINE_CONTINUATION_RE[escapeCharacter];
  const lines = text.replaceAll(continuation, (gap) => ` ${gap.slice(1)}`);

  if (lines === text) {
    return findAllSecrets(text, escapeCharacter);
  }

  const spaced = text.replaceAll(continuation, (gap) => " ".repeat(gap.length));

  return [
    ...findSecrets(lines, escapeCharacter),
    ...findAllSecrets(spaced, escapeCharacter),
    ...findJoinedSecrets(text, escapeCharacter),
  ];
};

const QUOTE_RE = /["']/u;

// A shell reads a string that nothing closes to the end of the command, so the
// secrets of an instruction are also those of its text with the missing quote.
const findInstructionSecrets: FindSpans = (text, escapeCharacter) => {
  const secrets = findTextSecrets(text, escapeCharacter);
  const open = QUOTE_RE.exec(hideSpans(text, findShellStrings(text)));

  return open === null
    ? secrets
    : [
        ...secrets,
        ...findTextSecrets(text + open[0], escapeCharacter).flatMap(
          ({ end, start }) =>
            start < text.length
              ? [{ end: Math.min(end, text.length), start }]
              : []
        ),
      ];
};

/** The secrets in a text without what `gap` matches, at their places in it. */
export const findSecretsAcross = (text: string, gap: RegExp): Span[] => {
  const { joined, places } = omitMatches(text, gap);

  return placeSpans(findTextSecrets(joined), places);
};

// A blank that BuildKit does not take for the end of a line, as `\s` finds it.
const withPlainBlanks = (text: string): string =>
  replaceNextLine(text).replaceAll("\r", " ");

// `ENV API_TOKEN: <value>`, as in YAML.
const LAST_COLON_RE = /:$/u;

// The variables that an ENV or ARG sets, or the labels of a LABEL. `ENV KEY value`
// sets one, and its value is the rest of the text.
const findVariables = (
  instruction: string,
  args: string,
  escapeCharacter: EscapeCharacter
): EnvVariable[] => {
  const words = splitEnvWords(args, escapeCharacter);

  const variables = words.map(({ end, start }) => {
    const [name] = args.slice(start, end).split("=", 1);

    return {
      end,
      key: name.replaceAll(QUOTING_RE, "").replace(LAST_COLON_RE, ""),
      start: start + name.length + "=".length,
      wordStart: start,
    };
  });

  const [first] = variables;

  return instruction !== "ARG" && first !== undefined && first.start > first.end
    ? words.slice(1, 2).map(({ start }) => ({
        end: args.length,
        key: first.key,
        start,
        wordStart: first.wordStart,
      }))
    : variables;
};

// A plain value has no other quote and no escape in it. It is in quotes or ends
// at a blank or a quote.
const PLAIN_QUOTED_RE = /(?:"[^"'\\`]*"|'[^"'\\`]*')(?=["'\s]|$)/uy;
const PLAIN_RUN_RE = /[^\s"'\\`]*/uy;
const ESCAPE_CHARACTERS: ReadonlySet<string | undefined> = new Set(["\\", "`"]);

const NOT_PLAIN = -1;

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
    const variable: Span = variables.at(at) ?? { end, start };

    return variable.start === start
      ? variable.end
      : innerValueEnd(args, end, readPlain(start), variable.end);
  };
};

// The arguments of an ENV or ARG, with what the lines around it say.
interface EnvLine {
  args: string;
  escapeCharacter: EscapeCharacter;
  facts?: EnvFacts;
  instruction: string;
}

// The secrets that `no-secrets-in-env` reports. The rule ends a `key=value` word at a
// blank, also inside quotes. To BuildKit, the value of a variable goes on there.
const findReportedSecrets = (
  { args, escapeCharacter, facts, instruction }: EnvLine,
  variables: readonly EnvVariable[]
): Span[] => {
  const readEnd = createEndReader(args, variables);

  return readEnvSecrets(instruction, args, {
    escapeCharacter,
    lookup: (name) => facts?.values.get(name),
  }).flatMap(({ hidden, secrets }) => [
    ...hidden,
    ...secrets.flatMap(({ mayGoOn, places }) =>
      mayGoOn
        ? places.map(({ end, start }) => ({
            end: readEnd({ end, start }),
            start,
          }))
        : places
    ),
  ]);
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
      const end = readEnd({ end: start, start });
      const judged = args.slice(start, Math.min(end, start + JUDGED_LENGTH));

      if (holdsSecret(judged)) {
        spans.push({ end, start });
      }
    }
  }

  return spans;
};

const CONSTANT_RE = /^[A-Z_][A-Z\d_]*$/u;

// Docker refuses `ENV API_TOKEN=two words`, or takes the second word of an ARG for a
// name. A word without a `=` behind a secret is a part of that secret.
const findStrayWords = (
  instruction: string,
  variables: readonly EnvVariable[],
  secrets: readonly Span[]
): Span[] => {
  const ordered = inOrder(secrets);
  let at = 0;
  let isBehindSecret = false;

  return variables.flatMap(({ end, key, start, wordStart }) => {
    const hasValue = start <= end;

    while (at < ordered.length && ordered[at].end <= wordStart) {
      at += 1;
    }

    const isStray =
      isBehindSecret &&
      !hasValue &&
      !(instruction === "ARG" && CONSTANT_RE.test(key));

    const isEmpty = !hasValue || start === end;
    const isFound = at < ordered.length && ordered[at].start < end;

    isBehindSecret = isStray || isFound || (isEmpty && looksSecret(key));

    return isStray ? [{ end, start: wordStart }] : [];
  });
};

// The secret values of an ENV or ARG, those that `no-secrets-in-env` reports
// included, and those that a reported secret in another line is made of.
const findVariableSecrets = (line: EnvLine): Span[] => {
  const { args, escapeCharacter, facts, instruction } = line;
  const variables = findVariables(instruction, args, escapeCharacter);

  // The rule leaves out a literal that it takes for a label or an unused word. It may
  // still be a secret, so it is not shown.
  const holdsText = (text: string): boolean =>
    isMaskedSecretValue(text) ||
    hasLiteralText(
      readDockerfileValue(text, { escapeCharacter, keepsAlternatives: true })
        .text
    );

  const named = variables.filter(
    ({ end, key, start }) =>
      facts?.leaked.has(key) === true ||
      (looksSecret(key) && holdsText(args.slice(start, end)))
  );

  const secrets = [
    ...findReportedSecrets(line, variables),
    ...findPairSecrets(args, variables),
    ...variables.flatMap(({ end, start }) =>
      moveSpans(findSpacedSecrets(args.slice(start, end), []), start)
    ),
    ...named,
  ];

  return [...secrets, ...findStrayWords(instruction, variables, secrets)];
};

const PAIR_KEYWORDS: ReadonlySet<string> = new Set(["ARG", "ENV", "LABEL"]);

// The arguments of an ENV, ARG or LABEL, also as the trigger of an ONBUILD, or
// null for another instruction.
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

  return PAIR_KEYWORDS.has(keyword) ? { args, keyword } : null;
};

// A heredoc or a Compose file may hold a Dockerfile, whose instructions the
// parser does not list. In a script there, `env` is a command.
const CAPITAL_ENV_RE = /^\s*(?:ARG|ENV|LABEL|ONBUILD)(?=[\s\\`]|$)/u;

interface RunContext {
  escapeCharacter: EscapeCharacter;
  facts?: EnvFacts;
  isInstruction: boolean;
}

// The secrets of an ENV, ARG or LABEL in joined lines. BuildKit takes each
// continuation out, so `ENV DB_SEC\` and `RET=value` below it set DB_SECRET.
const findEnvInstructionSecrets = (
  text: string,
  { escapeCharacter, facts, isInstruction }: RunContext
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
          // The flags. These instructions have none, but the rule reads them as
          // variables.
          ...findVariableSecrets({
            args: line.slice(0, start),
            escapeCharacter,
            instruction: "ARG",
          }),
          ...moveSpans(
            findVariableSecrets({
              args: line.slice(start),
              escapeCharacter,
              facts,
              instruction: env.keyword,
            }),
            start
          ),
        ]
      : [];

  const spans = [
    ...(line === joined ? [] : findAllSecrets(line, escapeCharacter)),
    ...variables,
  ];

  return placeSpans(moveSpans(spans, joined.indexOf(written)), places);
};

// The marks in front of the text of a comment, and those of a YAML list or mapping
// in it.
const COMMENT_MARKS_RE =
  /^[\p{White_Space}\uFEFF]*#[#\s]*(?:[-?](?=[ \t])|[{[ \t])*(?:[&!]\S*[ \t]+)?/u;

const COMMENTED_SETTING_RE =
  /^["']?(?<key>[\w.-]+)["']?[ \t]*(?<sign>=|:(?=[ \t]))[ \t]*(?<value>\S[^\n]*)$/u;

// Behind a value that is no plain text, a command or a sentence goes on.
const SHELL_SIGN_RE = /["'`&|<>$]|\s;|(?:^|\s)-/u;

const isSettingSecret = (key: string, value: string): boolean => {
  const [word] = value.split(WHITESPACE_RE, 1);

  return looksSecret(key) && isMaskedSecretValue(word);
};

const isMixed = (word: string): boolean =>
  /\d/u.test(word) && /[a-z]/iu.test(word);

/** The matches in the text that the caller takes for secrets. */
export const findWords = (
  text: string,
  words: RegExp,
  isFound: (word: string) => boolean
): Span[] =>
  findMatches(text, words).flatMap(({ 0: word, index }) =>
    isFound(word) ? [{ end: index + word.length, start: index }] : []
  );

// A long word of letters and digits is a value, though nothing names it. The digest of
// an image is public.
const UNNAMED_VALUE_RE = /(?<![A-Za-z\d]|sha256:)[A-Za-z\d]{16,}/gu;

interface CommentContext {
  escapeCharacter?: EscapeCharacter;
  /** In a YAML file, a quote or a sign of the shell is a part of a value. */
  isYaml?: boolean;
}

const SETTING_NAME_RE = /(?<name>[\w.-]{1,64})["']?[=:]\s*/gu;
const NAME_END_RE = /,\s|$/gu;

/**
 * The secrets among the names of an ignore, where `{API_TOKEN: <value>` is a setting
 * and no rule. The value can hold blanks, and a comma without a blank behind it.
 */
export const findSettingValues = (namesText: string): Span[] => {
  const spans: Span[] = [];
  let readTo = 0;

  for (const { 0: lead, groups, index } of namesText.matchAll(
    SETTING_NAME_RE
  )) {
    if (index >= readTo && looksSecret(groups?.name ?? "")) {
      const start = index + lead.length;

      NAME_END_RE.lastIndex = start;
      readTo = NAME_END_RE.exec(namesText)?.index ?? namesText.length;
      spans.push({ end: readTo, start });
    }
  }

  return spans;
};

const HASH_RE = /^[\p{White_Space}\uFEFF]*#/u;
const IGNORE_RE = /[#\s]*docker-doctor-ignore\S*/uy;
const REASON_START_RE = /\s--(?=\s)/gu;

interface IgnoreComment {
  // Where the reason starts, or the comment when it ignores no rule.
  reasonStart: number;
  secrets: Span[];
}

// A reason can be an ignore comment too, as often as the file likes, so this is a loop
// that reads each character once.
const readIgnores = (comment: string): IgnoreComment => {
  const secrets: Span[] = [];
  let reasonStart = 0;

  IGNORE_RE.lastIndex = HASH_RE.exec(comment)?.[0].length ?? comment.length;

  while (IGNORE_RE.test(comment)) {
    const start = IGNORE_RE.lastIndex;

    REASON_START_RE.lastIndex = start;

    const end = REASON_START_RE.exec(comment)?.index ?? comment.length;

    for (const secret of moveSpans(
      findSettingValues(comment.slice(start, end)),
      start
    )) {
      secrets.push(secret);
    }

    reasonStart = Math.min(end + " --".length, comment.length);
    IGNORE_RE.lastIndex = reasonStart;
  }

  return { reasonStart, secrets };
};

/**
 * The secrets of an instruction or a setting that is commented out. The value of a
 * setting is the rest of its line.
 */
export const findCommentSecrets = (
  comment: string,
  { escapeCharacter = "\\", isYaml = false }: CommentContext = {}
): Span[] => {
  const { reasonStart, secrets } = readIgnores(comment);

  // A reason is read like a comment of its own.
  const written =
    reasonStart === 0 ? comment : `#${comment.slice(reasonStart)}`;

  const marks = COMMENT_MARKS_RE.exec(written)?.[0] ?? "";
  const text = written.slice(marks.length).trimEnd();

  const {
    key = "",
    sign,
    value = "",
  } = COMMENTED_SETTING_RE.exec(text)?.groups ?? {};

  const start = text.length - value.length;

  const isWhole =
    isYaml || sign === ":" || marks.includes("-") || !SHELL_SIGN_RE.test(value);

  return [
    ...secrets,
    ...moveSpans(
      [
        ...(isWhole && isSettingSecret(key, value)
          ? [{ end: text.length, start }]
          : []),
        ...(isWhole ? moveSpans(findSpacedSecrets(value), start) : []),
        ...findEnvInstructionSecrets(text, {
          escapeCharacter,
          isInstruction: false,
        }),
        ...findWords(text, UNNAMED_VALUE_RE, isMixed),
      ],
      comment.length - written.length + marks.length
    ),
  ];
};

const PIECE_RE = /[^\s"'`,;()[\]{}<>=:]{4,}/gu;
const SENTENCE_END_RE = /[.!?]$/u;

/** The words of the comments that a secret outside of them holds too. */
export const findRepeatedSecrets = (
  text: string,
  comments: readonly Span[],
  secrets: readonly Span[]
): Span[] => {
  const pieces = new Set<string>();
  let at = 0;

  for (const secret of comments.length === 0 ? [] : inOrder(secrets)) {
    while (at < comments.length && comments[at].end <= secret.start) {
      at += 1;
    }

    if (at === comments.length || secret.start < comments[at].start) {
      for (const [piece] of findMatches(
        text.slice(secret.start, secret.end),
        PIECE_RE
      )) {
        pieces.add(piece);
      }
    }
  }

  return comments.flatMap((comment) =>
    moveSpans(
      findWords(
        text.slice(comment.start, comment.end),
        PIECE_RE,
        (piece) =>
          pieces.has(piece) || pieces.has(piece.replace(SENTENCE_END_RE, ""))
      ),
      comment.start
    )
  );
};

/**
 * Masks credentials in text quoted from a scanned file before it becomes
 * part of a diagnostic. Detection stays with the secrets rules. This only
 * keeps a value they would flag, or an absolute path under a secret key, out
 * of messages, reports and PR comments.
 */
export const redactSecrets = (text: string): string =>
  maskSpans(text, findTextSecrets(text));

// A message quotes a key as it stands in the file, and a list entry cut at a colon is a
// key to YAML: `'API_TOKEN=two words'`.
const QUOTED_TEXT_RE = /'(?<text>[^']*)'/gu;
const NAME_IN_FRONT_RE = /^[^\s'=]+=/u;

/** The values of settings in a text that is a name to its reader. */
export const findNamedValues = (text: string): Span[] =>
  findSettingValues(text).filter(({ end, start }) =>
    isMaskedSecretValue(text.slice(start, end).trim())
  );

const findQuotedEntries = (message: string): Span[] =>
  findMatches(message, QUOTED_TEXT_RE).flatMap(({ groups, index }) => {
    const { text = "" } = groups ?? {};
    const from = NAME_IN_FRONT_RE.exec(text)?.[0].length ?? 0;

    return moveSpans(
      [
        ...findNamedValues(text),
        ...moveSpans(findSpacedSecrets(text.slice(from)), from),
      ],
      index + "'".length
    );
  });

/** The same for the message of a finding. */
export const redactMessage = (message: string): string =>
  maskSpans(message, [
    ...findTextSecrets(message),
    ...findQuotedEntries(message),
  ]);

/** The same for the command of an instruction. */
export const redactCommand = (command: string): string =>
  maskSpans(command, findInstructionSecrets(command, "\\"));

// A secret key whose value is a YAML block scalar: `TOKEN: |`, `TOKEN: >-`,
// `TOKEN: |2-`. The value sits on the lines below that are indented deeper
// than the key.
const BLOCK_SCALAR_KEY_RE =
  /^(?<lead>[ \t]*(?:-[ \t]+)?)(?<key>[\w.-]+):[ \t]+(?<indicator>[|>].*)$/u;

const BLOCK_INDICATOR_RE = /^[|>](?:[1-9][-+]?|[-+][1-9]?)?$/u;

const SKIPPED_LINE_RE = /^\p{White_Space}*(?:#[^\n]*)?$/u;

// BuildKit drops a comment or blank line inside a continuation, and the
// continuation goes on past it. A byte order mark is text to it, except at the
// start of the file.
const isSkippedLine = (line: string, index: number): boolean =>
  SKIPPED_LINE_RE.test(index === 0 ? stripLeadingBom(line) : line);

const INDENT_RE = /^[ \t]*/u;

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

// The column of a secret key whose value is a block scalar on the lines
// below, or undefined.
const blockKeyColumn = (line: string): number | undefined => {
  const block = BLOCK_SCALAR_KEY_RE.exec(line)?.groups;

  return block !== undefined &&
    isBlockIndicator(block.indicator) &&
    looksSecret(block.key)
    ? block.lead.length
    : undefined;
};

const isInBlock = (line: string, keyColumn: number): boolean => {
  const indent = INDENT_RE.exec(line)?.[0] ?? "";

  return indent.length === line.length || indent.length > keyColumn;
};

const maskBlockLine = (line: string): string => {
  const indent = INDENT_RE.exec(line)?.[0] ?? "";

  return indent.length === line.length ? line : `${indent}${REDACTED}`;
};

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

const findRunSecrets = (
  lines: readonly string[],
  context: RunContext
): Span[] => {
  const { escapeCharacter, isInstruction } = context;
  const text = lines.join("\n");
  const find = isInstruction ? findInstructionSecrets : findTextSecrets;

  return [
    ...find(text, escapeCharacter),
    ...findEnvInstructionSecrets(text, context),
  ];
};

// The secrets of each such instruction that starts below the first of these lines. A
// heredoc may write a Dockerfile, where such a line starts an instruction. In a
// script or behind `RUN \`, the shell joins it to the line above, so what the joined
// lines hide stays hidden.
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
    moveSpans(
      findRunSecrets(part.lines, { escapeCharacter, isInstruction: false }),
      part.start
    )
  );
};

// Where each line starts in the text that the lines make up.
const findLineStarts = (lines: readonly string[]): number[] => {
  let next = 0;

  return lines.map((line) => {
    const start = next;

    next += line.length + "\n".length;

    return start;
  });
};

// Lines of a run that stand next to each other in the file. `by` is how far the
// file holds them behind their place in the run.
interface RunPart extends Span {
  by: number;
}

const findRunParts = (
  run: readonly number[],
  lines: readonly string[],
  lineStarts: readonly number[]
): RunPart[] => {
  const parts: RunPart[] = [];
  let next = 0;

  for (const index of run) {
    const by = lineStarts[index] - next;
    const end = next + lines[index].length;
    const last = parts.at(-1);

    if (last?.by === by) {
      last.end = end;
    } else {
      parts.push({ by, end, start: next });
    }

    next = end + "\n".length;
  }

  return parts;
};

// Moves the spans of a run to their place in the file. One that goes on behind a
// comment or a blank line leaves that line out.
const moveToFile = (
  spans: readonly Span[],
  parts: readonly RunPart[]
): Span[] => {
  const moved: Span[] = [];
  let first = 0;

  for (const { end, start } of inOrder(spans)) {
    while (parts[first].end < start) {
      first += 1;
    }

    for (let at = first; at < parts.length && parts[at].start < end; at += 1) {
      const { by, ...part } = parts[at];

      moved.push({
        end: by + Math.min(end, part.end),
        start: by + Math.max(start, part.start),
      });
    }
  }

  return moved;
};

// Outside a command, a quote can be a part of the value.
const findSettingLines = findValues(SETTING_LINE_RE, isSecretSetting);

const COMMENT_LINE_RE = /^[\p{White_Space}\uFEFF]*#/u;

// The secrets of a file, each run of joined lines read as one text.
const findLineSecrets = (
  lines: readonly string[],
  lineStarts: readonly number[],
  instructions: readonly DockerfileInstruction[],
  escapeCharacter: EscapeCharacter
): Span[] => {
  const starts = new Set(instructions.map(({ line }) => line - 1));
  const facts = readEnvFacts(instructions);

  return findJoinedRuns(lines, starts, escapeCharacter).flatMap((run) => {
    const runLines = run.map((index) => lines[index]);
    const isInstruction = starts.has(run[0]);

    const comment = COMMENT_LINE_RE.test(runLines[0])
      ? findCommentSecrets(runLines[0], { escapeCharacter })
      : [];

    return moveToFile(
      [
        ...comment,
        ...findRunSecrets(runLines, {
          escapeCharacter,
          facts: facts.get(run[0] + 1),
          isInstruction,
        }),
        ...findLowerEnvSecrets(runLines, escapeCharacter),
        ...(isInstruction
          ? []
          : findSettingLines(runLines.join("\n"), escapeCharacter)),
      ],
      findRunParts(run, lines, lineStarts)
    );
  });
};

// Where a command of a script ends: a line break outside its strings and
// comments that no backslash covers. A private key is one text as well, and so is
// an element of an XML file.
const COMMAND_END_RE = new RegExp(
  [
    String.raw`\\.`,
    "'[^']*'",
    String.raw`"(?:[^"\\]|\\.)*"`,
    String.raw`(?<![^\s;&|()])#[^\n]*`,
    "-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?:(?!-----END).)*",
    XML_TAG + XML_VALUE,
    String.raw`(?<end>\n)`,
  ].join("|"),
  "gsu"
);

// The secrets of the commands that span lines. One on a single line is found with
// the lines of the file.
const findLongCommandSecrets = (script: string): Span[] => {
  const ends = findMatches(script, COMMAND_END_RE).flatMap(
    ({ groups, index }) => (groups?.end === undefined ? [] : [index])
  );

  let next = 0;

  return [...ends, script.length].flatMap((end) => {
    const start = next;
    const command = script.slice(start, end);

    next = end + "\n".length;

    return command.includes("\n")
      ? moveSpans(findTextSecrets(command), start)
      : [];
  });
};

const LETTER_RE = /[a-z]/iu;

// The lines between a heredoc's opener and the line that ends it.
const findHeredocs = (
  lines: readonly string[],
  instructions: readonly DockerfileInstruction[]
): Span[] =>
  instructions.flatMap(({ heredocHeader, heredocStart = 0, line, raw }) => {
    if (heredocHeader === undefined) {
      return [];
    }

    // `line` is that of the keyword, and `raw` also holds the lines above it that
    // are an escape character alone.
    const above = raw.split("\n").findIndex((text) => LETTER_RE.test(text));

    let next = line - 1;
    let headerLines = heredocStart - above;

    while (headerLines > 0) {
      headerLines -= isSkippedLine(lines[next], next) ? 0 : 1;
      next += 1;
    }

    return findHeredocOpeners(heredocHeader).map((opener) => {
      const start = next;

      while (next < lines.length && !isHeredocEnd(lines[next], opener)) {
        next += 1;
      }

      const end = next;

      next += 1;

      return { end, start };
    });
  });

// A key without a value on its line, as in YAML and JSON.
const OPEN_KEY_RE =
  /^(?<lead>[ \t{[,-]*)(?<quote>["']?)(?<key>\w[\w.-]*)["']?[ \t]*:(?:[ \t]+#.*)?$/u;

const LIST_ITEM_RE = /^-(?:[ \t]|$)/u;

/** The lines below a secret key that hold its value: those of a list or a mapping. */
export const findOpenKeySecrets = (lines: readonly string[]): Span[] => {
  const spans: Span[] = [];
  let lineStart = 0;
  let keyColumn: number | undefined;
  let isNext = false;

  for (const line of lines) {
    const text = line.trim();
    const indent = line.length - line.trimStart().length;

    // A list may stand as far left as its key.
    const depth = LIST_ITEM_RE.test(text) ? indent + 1 : indent;
    const isBelowKey = keyColumn !== undefined && depth > keyColumn;

    if (text !== "" && (isNext || isBelowKey)) {
      const start = lineStart + indent;

      spans.push({ end: start + text.length, start });
      isNext = false;
    } else if (text !== "") {
      const {
        key = "",
        lead = "",
        quote,
      } = OPEN_KEY_RE.exec(line.trimEnd())?.groups ?? {};

      keyColumn = looksSecret(key) ? lead.length : undefined;
      // JSON gives a line break and the blanks behind it no meaning.
      isNext = keyColumn !== undefined && quote !== "";
    }

    lineStart += line.length + "\n".length;
  }

  return spans;
};

// A heredoc holds a script of its own, whose strings can span lines and whose
// lines go on after a backslash, whatever the `escape` directive says.
const findHeredocSecrets = (
  lines: readonly string[],
  lineStarts: readonly number[],
  instructions: readonly DockerfileInstruction[]
): Span[] =>
  findHeredocs(lines, instructions).flatMap(({ end, start }) => {
    const body = lines.slice(start, end);

    return moveSpans(
      [...findLongCommandSecrets(body.join("\n")), ...findOpenKeySecrets(body)],
      lineStarts[start]
    );
  });

/** The secrets of a file by their place in it, without those of a YAML block. */
export const findFileSecrets = (
  lines: readonly string[],
  instructions: readonly DockerfileInstruction[] = [],
  escapeCharacter: EscapeCharacter = "\\"
): Span[] => {
  const lineStarts = findLineStarts(lines);

  return [
    ...findHeredocSecrets(lines, lineStarts, instructions),
    ...findLineSecrets(lines, lineStarts, instructions, escapeCharacter),
  ];
};

/**
 * The secrets of a Dockerfile by their place in it. Lines are joined as BuildKit
 * joins them, with the escape character that the file sets. An ENV or ARG, also
 * one in a heredoc, is read as `no-secrets-in-env` reads it.
 */
export const findDockerfileSecrets = (lines: readonly string[]): Span[] => {
  const escapeCharacter = escapeCharacterOf(lines);
  const text = lines.join("\n");
  const lineStarts = findLineStarts(lines);

  const secrets = findFileSecrets(
    lines,
    readKnownInstructions(text, escapeCharacter),
    escapeCharacter
  );

  const comments = lines.flatMap((line, index) =>
    COMMENT_LINE_RE.test(line)
      ? [{ end: lineStarts[index] + line.length, start: lineStarts[index] }]
      : []
  );

  return [...secrets, ...findRepeatedSecrets(text, comments, secrets)];
};

/**
 * Masks the secrets of a file, and the lines of a YAML block scalar under a
 * secret key. All secrets are masked at once, because the mask of one can hide
 * the quote or the backslash that shows where another ends.
 */
export const maskLines = (
  lines: readonly string[],
  secrets: readonly Span[]
): string[] => {
  const masked = maskSpans(lines.join("\n"), secrets).split("\n");
  let keyColumn: number | undefined;

  return lines.map((line, index) => {
    if (keyColumn !== undefined && isInBlock(line, keyColumn)) {
      return maskBlockLine(line);
    }

    keyColumn = blockKeyColumn(line);

    return masked[index];
  });
};

/**
 * Masks the lines of a file like `redactSecrets`, and also the lines of a
 * YAML block scalar under a secret key. The file is read as a Dockerfile, so
 * what `no-secrets-in-env` reports is masked.
 */
export const redactSecretLines = (lines: readonly string[]): string[] =>
  maskLines(lines, findDockerfileSecrets(lines));
