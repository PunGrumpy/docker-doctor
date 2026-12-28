import type { TextPlace } from "../parsers/variable-value";
import { UNKNOWN } from "../parsers/variable-value";
import { findMatches } from "../text";
import { applyNestedDefaults } from "./compose-mounts";

/** Where a secret starts and ends in a text. */
export type SecretPlace = TextPlace;

// A bare `_KEY` suffix would also catch PRIMARY_KEY and PUBLIC_KEY, so only
// the words that name a credential count.
const CREDENTIAL_KEY_WORDS = [
  "master",
  "encryption",
  "signing",
  "access",
  "service",
  "service[_-]role",
  "admin",
  "license",
  "hmac",
  "jwt",
  "openai",
  "anthropic",
  "gemini",
  "mistral",
  "cohere",
  "groq",
  "deepseek",
  "openrouter",
  "huggingface",
  "hf",
] as const;

const TOKEN_WORD = /(?:^|[_-])token(?:[_-]|$)/iu;

const OTHER_SECRET_KEY_PATTERNS: readonly RegExp[] = [
  new RegExp(`(?:^|[_-])(?:${CREDENTIAL_KEY_WORDS.join("|")})[_-]key$`, "iu"),
  // No leading separator, for PGPASSWORD and PGPASSWD.
  /passw(?:or)?d(?:[_-]|$)/iu,
  /(?:^|[_-])(?:pword|psw)(?:[_-]|$)/iu,
  // SMTP_PASS. Only as the last word, so PASS_THROUGH and BYPASS stay out.
  /[_-]pass$/iu,
  /(?:^|[_-])credentials?(?:[_-]|$)/iu,
  /(?:^|[_-])secret(?:[_-]|$)/iu,
  /(?:^|[_-])api_key(?:[_-]|$)/iu,
  /(?:^|[_-])apikey(?:[_-]|$)/iu,
  /(?:^|[_-])private_key(?:[_-]|$)/iu,
  // GITHUB_PAT; the trailing separator keeps PATH and PATTERN out.
  /(?:^|[_-])pat(?:[_-]|$)/iu,
];

const AUTH_WORD = /(?:^|[_-])auth(?:[_-]|$)/iu;

// These match a key in its normal form. A bare `PWD` is the working directory, and a
// bare `TOKENS` is a count, so both need the word in front of them.
const NORMAL_KEY_PATTERNS: readonly RegExp[] = [
  /_(?:pwd|pw)$/iu,
  /passphrase(?:_|$)/iu,
  /(?:^|_)passwords$/iu,
  /(?:^|_)api_keys$/iu,
  /(?:^|_)(?:access|api|auth|bearer|refresh)_?tokens$/iu,
  /(?:^|_)(?:access|api|auth|bearer|refresh)token$/iu,
  /(?:^|_)clientsecret$/iu,
  /apikey$/iu,
  // The key that Laravel encrypts with.
  /^app_key$/iu,
];

// The last word of a key that describes a secret instead of holding it.
// `POSTGRES_PASSWORD_FILE=/run/secrets/...` is the setup both secrets rules
// recommend. A word that can be the credential itself (`header`, `hash`,
// `salt`, `key`, `value`, `url`, `uri`, `dsn`, `id`, `user`) is not listed,
// so `AUTH_HEADER` and `API_TOKEN_ID` stay reported.
const SECRET_DESCRIPTOR_WORDS = [
  // Where the secret lives.
  "file",
  "path",
  "dir",
  "sock",
  "socket",
  // How long it lasts, or how long it must be.
  "ttl",
  "timeout",
  "seconds",
  "minutes",
  "hours",
  "days",
  "expire",
  "expires",
  "expiry",
  "expiration",
  "expires?[_-]in",
  "length",
  // How many, or how large.
  "limit",
  "budget",
  "count",
  "attempts",
  "size",
  // Which one, or which scheme guards it.
  "name",
  "type",
  "mode",
  "driver",
  "method",
  "policy",
  "provider",
  "algorithm",
  // Whether the check is on.
  "enabled",
  "disabled",
] as const;

const SECRET_DESCRIPTOR_SUFFIX = new RegExp(
  `[_-](?:${SECRET_DESCRIPTOR_WORDS.join("|")})$`,
  "iu"
);

// `MAX_TOKEN` and `MIN_TOKENS` name a bound on a count of tokens. The bound
// applies only while `token` is the one secret word in the key, so
// `MAX_SECRET_KEY`, `MAX_PASSWORD` and `MAX_BOT_TOKEN` stay secret keys.
const TOKEN_BOUND = /^(?:max|min)[_-]tokens?(?:[_-]|$)/iu;

// `NEXT_PUBLIC_API_KEY` and `VITE_PUBLIC_TOKEN` are shipped to the browser by
// design. Docker's SecretsUsedInArgOrEnv build check skips them too.
const PUBLIC_WORD = /(?:^|[_-])public(?:[_-]|$)/iu;

// `TOKEN_VERSION` or `DOCKER_CREDENTIAL_GCR_VERSION` pins a release. Docker's
// build check skips the word anywhere in the key.
const VERSION_WORD = /(?:^|[_-])version(?:[_-]|$)/iu;

// The last word of a key that tells how a program uses a secret or where it asks for
// one. The mask still hides the value, since showing a secret costs more than hiding a
// host name.
const SETTING_WORDS = [
  "alg",
  "algo",
  "arn",
  "audience",
  "client_id",
  "domain",
  "encryption",
  "endpoint",
  "engine",
  "field",
  "format",
  "hasher",
  "helper",
  "host",
  "hostname",
  "image",
  "interval",
  "issuer",
  "iterations",
  "level",
  "lifetime",
  "location",
  "namespace",
  "permissions",
  "plugin",
  "port",
  "prefix",
  "providers",
  "realm",
  "ref",
  "region",
  "replicas",
  "retries",
  "role",
  "rounds",
  "scheme",
  "scope",
  "scopes",
  "source",
  "store",
  "strategy",
] as const;

const SETTING_SUFFIX = new RegExp(`_(?:${SETTING_WORDS.join("|")})$`, "iu");

// `AUTH_DB` tells where to log in, and `PASSWORD_DB` holds the password of the database.
// In another spelling, as in `secretManager`, the word is a part of a setting.
const PLACE_SUFFIX = /_(?:backend|database|db|manager|server|service)$/iu;

const OAUTH_RE = /oAuth/gu;
const CAMEL_BOUNDARY_RE = /(?<=[a-z0-9])(?=[A-Z])/gu;
const SEPARATORS_RE = /[._-]+/gu;
const LAST_DIGIT_RE = /(?<=[a-z])\d$/iu;

// `clientSecret`, `app.client-secret` and `App__Client__Secret` as `client_secret`, and
// `DB_PASSWORD2` without its number.
const toNormalForm = (key: string): string =>
  key
    .replaceAll(OAUTH_RE, "oauth")
    .replaceAll(CAMEL_BOUNDARY_RE, "_")
    .replaceAll(SEPARATORS_RE, "_")
    .replace(LAST_DIGIT_RE, "");

// `MAX_ACCESS_TOKENS` is a number of tokens.
const TOKEN_NUMBER_RE = /^(?:max|min|num)_(?:\w+_)?tokens$/iu;

const holdsSecretWord = (key: string): boolean =>
  (TOKEN_WORD.test(key) && !TOKEN_BOUND.test(key)) ||
  OTHER_SECRET_KEY_PATTERNS.some((regex) => regex.test(key));

const isDescription = (key: string): boolean =>
  SECRET_DESCRIPTOR_SUFFIX.test(key) || PUBLIC_WORD.test(key);

const isSecretAsWritten = (key: string): boolean =>
  !isDescription(key) && (holdsSecretWord(key) || AUTH_WORD.test(key));

// `auth` counts only as written. In `app.auth.mode` or `authButton` it is a topic.
const isSecretInNormalForm = (key: string): boolean =>
  !isDescription(key) &&
  !TOKEN_NUMBER_RE.test(key) &&
  (holdsSecretWord(key) ||
    NORMAL_KEY_PATTERNS.some((regex) => regex.test(key)));

const isSetting = (key: string, normal: string): boolean =>
  SETTING_SUFFIX.test(normal) ||
  (PLACE_SUFFIX.test(normal) && !holdsSecretWord(key));

/**
 * Whether a printed value under this key is masked. It ignores the version allowance
 * and the words of a setting, because an unmasked token costs more than a masked
 * version.
 */
export const isMaskedSecretKey = (key: string): boolean =>
  isSecretAsWritten(key) || isSecretInNormalForm(toNormalForm(key));

/** Whether the secrets rules report a literal value under this key. */
export const isSecretKey = (key: string): boolean => {
  const normal = toNormalForm(key);

  if (isSetting(key, normal)) {
    return false;
  }

  return (
    (!VERSION_WORD.test(key) && isSecretAsWritten(key)) ||
    (!VERSION_WORD.test(normal) && isSecretInNormalForm(normal))
  );
};

const CREDENTIAL_FREE_URL = /^[a-z][a-z0-9+.-]*:\/\/[^@/\s]*(?:\/|$)/iu;

// An on/off switch is not a secret. `AUTH_ENABLED=true` matches the `auth`
// key pattern and `MYSQL_ALLOW_EMPTY_PASSWORD=yes` matches `password`. The
// digits are for `MYSQL_RANDOM_ROOT_PASSWORD=1`, whose key says nothing
// about a switch. No other digit is a switch.
const SWITCH_VALUE = /^(?:true|false|yes|no|on|off|0|1)$/iu;

// `ENV TOKEN=""` / `ARG KEY=''` declare a build-time secret with no value;
// the quotes are shell syntax, not a literal.
const SURROUNDING_QUOTES_RE = /^(?<quote>["'])(?<inner>.*)\k<quote>$/su;

// A value that is one `${NAME:-default}` or `${NAME-default}` interpolation.
// Compose and Docker use the default whenever the variable is unset, so a
// literal default is a secret kept in the file. The name is a variable name
// and nothing else, so the `-` in `${VAR?must-be-set}` or `${VAR+other-word}`
// is not read as the default separator.
const INTERPOLATION_DEFAULT_RE = /^\$\{[A-Za-z_]\w*:?-(?<fallback>.*)\}$/su;

// `REDIS_AUTH=none` turns a check off or on.
const SETTING_VALUE = /^(?:none|null|nil|disabled?|enabled?)$/iu;

// `GOOGLE_APPLICATION_CREDENTIALS=/run/secrets/gcp.json` names the file that holds the
// credential, like a `_FILE` key does. So does `./gcp.json` or `C:\\secrets\\gcp.json`.
const ABSOLUTE_PATH = /^\/[^\s]*$/u;
const RELATIVE_PATH = /^(?:\.{1,2}|~)[\\/]/u;
const WINDOWS_PATH = /^[a-z]:[\\/][\w .\\/-]+$/iu;

const FILE_NAME =
  /^[\w./\\-]+\.(?:cer|conf|crt|env|ini|jks|json|key|p12|pem|pfx|pub|toml|txt|ya?ml)$/iu;

const BASE64_RE = /^[A-Za-z\d+/]+(?<padding>={0,2})$/u;
const MIN_KEY_SEGMENT = 16;

/** Whether a word mixes capitals, small letters and digits. */
export const isMixed = (text: string): boolean =>
  /[a-z]/u.test(text) && /[A-Z]/u.test(text) && /\d/u.test(text);

// One in 64 base64 keys starts with `/`. A path has no `=` at its end, and no long part
// of letters in both cases with digits.
const isBase64Key = (text: string): boolean => {
  const padding = BASE64_RE.exec(text)?.groups?.padding;

  return (
    padding !== undefined &&
    (padding !== "" ||
      text
        .split("/")
        .some((part) => part.length >= MIN_KEY_SEGMENT && isMixed(part)))
  );
};

const PATHS = [RELATIVE_PATH, WINDOWS_PATH, FILE_NAME];

const isPath = (text: string): boolean =>
  PATHS.some((regex) => regex.test(text)) ||
  (ABSOLUTE_PATH.test(text) && !isBase64Key(text));

const isLiteralText = (text: string): boolean =>
  text.length > 0 &&
  !text.startsWith("$") &&
  !SWITCH_VALUE.test(text) &&
  !CREDENTIAL_FREE_URL.test(text);

const withoutQuotesAndDefault = (value: string): string => {
  const unquoted = SURROUNDING_QUOTES_RE.exec(value)?.groups?.inner ?? value;

  const fallback = INTERPOLATION_DEFAULT_RE.exec(unquoted)?.groups?.fallback;

  if (fallback === undefined) {
    return unquoted;
  }

  const resolved = applyNestedDefaults(fallback);

  // A `}` that is left closes a variable with no default, or the value is
  // `${A:-x}${B:-y}` and not one interpolation.
  return resolved.includes("}") ? unquoted : resolved;
};

// Compose reads `$$` as one literal `$`, so `$$FAKE123` holds the text
// `$FAKE123` and names no variable. A Dockerfile gives `$$` no such meaning.
const ESCAPED_DOLLARS_RE = /^(?:\$\$)+/u;

const withoutEscapedDollars = (text: string): string =>
  text.slice(ESCAPED_DOLLARS_RE.exec(text)?.[0].length ?? 0);

// No scheme of a URL has a word this long, so the word is a value.
const LONG_SCHEME_RE = /^[a-z\d]{12,}:\/\//iu;

/**
 * Whether a value under a secret key must not be printed. An absolute path
 * counts, because a base64 key can start with `/` and look like one. A
 * literal behind Compose's `$$` counts in every kind of file, since masking
 * more than a rule flags is harmless.
 */
export const isMaskedSecretValue = (value: string): boolean => {
  const text = withoutEscapedDollars(withoutQuotesAndDefault(value));

  return LONG_SCHEME_RE.test(text) || isLiteralText(text);
};

// `<password>`, `{{password}}`, `{password}` and `{0}` are slots for a value.
const SLOT_RE = /^(?:<[^<>]*>|\{\{.*\}\}|\{%.*%\}|\{\s*(?:\w+\s*)?\})$/su;
const DOLLARS_RE = /^\$+$/u;

const EXEMPT_VALUES = [
  SWITCH_VALUE,
  SETTING_VALUE,
  SLOT_RE,
  DOLLARS_RE,
  CREDENTIAL_FREE_URL,
];

const isWholeSecret = (text: string): boolean =>
  text !== "" &&
  !isPath(text) &&
  !EXEMPT_VALUES.some((regex) => regex.test(text));

const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/gu;
const URL_START_RE = /^[a-z][a-z0-9+.-]*:\/\//iu;

// Shorter text beside a variable, as in `${NAME}-db`, is no password.
const MIN_PART_LENGTH = 4;

const isWord = (text: string): boolean =>
  !/\s/u.test(text) &&
  (text.match(LETTER_OR_DIGIT_RE)?.length ?? 0) >= MIN_PART_LENGTH;

// In front of a variable, `Bearer `, `admin:` and `acme_` say what follows.
const LABEL_RE = /[\s:=_.,;/@|-]$/u;

const LABEL_WORD_RE = /[^\s:=_.,;/@|-]{8,}/gu;

// `Hunter2Zq9Xw-` is a part of the secret all the same.
const holdsRandomWord = (part: string): boolean =>
  part.match(LABEL_WORD_RE)?.some(isMixed) ?? false;

// What makes an address or a path of the variable in front of it.
const ADDRESS_RE = /^(?:[/?#@.]|:\/\/|:\d{1,5}(?:[/?#\s]|$))/u;

// The literal text between variables. A part that a variable follows can name it.
const isPartSecret = (part: string, index: number, count: number): boolean => {
  const isLabel = index < count - 1 && LABEL_RE.test(part);
  const isAddress = index > 0 && ADDRESS_RE.test(part);

  if (isAddress) {
    return false;
  }

  return holdsRandomWord(part) || (!isLabel && isWord(part.trim()));
};

/** Whether a value has text of its own once its variables are taken out. */
export const hasLiteralText = (value: string): boolean =>
  /[\p{L}\p{N}]/u.test(value.replaceAll(UNKNOWN, ""));

const hasSecretPart = (text: string): boolean => {
  const parts = text.split(UNKNOWN);

  return parts.some((part, index) => isPartSecret(part, index, parts.length));
};

/**
 * Whether the text of a secret is in the file, for a value whose variables are read
 * already. Beside a variable without a value, a literal counts when it can be the
 * secret: `${PREFIX}hunter2` holds one, and `Bearer ${TOKEN}` holds none.
 */
export const isLiteralSecret = (value: string): boolean => {
  const quoted = value.trim();

  const text = (
    SURROUNDING_QUOTES_RE.exec(quoted)?.groups?.inner ?? quoted
  ).trim();

  if (!text.includes(UNKNOWN)) {
    return isWholeSecret(text);
  }

  return !URL_START_RE.test(text) && hasSecretPart(text);
};

const AUTH_KEY_RE = /auth(?:[-_](?:host|local))?$/iu;

const AUTH_METHOD_RE =
  /^(?:basic|bearer|caching_sha2_password|cert|digest|gss|ident|ldap|md5|mysql_native_password|pam|peer|radius|reject|scram-sha-\d+|sha256_password|sspi|trust|unix_socket)$/iu;

/** Whether the value of a key is a secret. `--auth=scram-sha-256` names a way to log in. */
export const isSecretPair = (key: string, value: string): boolean =>
  isSecretKey(key) &&
  isLiteralSecret(value) &&
  !(AUTH_KEY_RE.test(key) && AUTH_METHOD_RE.test(value.trim()));

// The userinfo of any `scheme://user:password@host` URL. A bare token can
// sit in the user part (`https://<token>@github.com`), so the redactor masks
// a user name even without a password. URL parsers split at the last `@`
// before the path, so `a:FAKE@pw@host` has the password `FAKE@pw`. RFC 3986
// keeps `/`, `?` and `#` out of userinfo, so `https://host:8443?to=a@b.com`
// has none. The greedy run backs off once to that last `@`, and `/` ends
// every run, so a later scheme never starts inside an earlier scan. A
// scheme starts where a run of scheme characters starts, so a long run is
// tried once, not once per character. The pattern is global, so use it with
// `matchAll` or `replaceAll`.
export const URL_USERINFO_RE =
  /(?<![a-z0-9+.-])[0-9+.-]*[a-z][a-z0-9+.-]*:\/\/(?<userinfo>[^\s/?#]+)@/giu;

// A password that is a template slot holds no literal: `#{pw}`, `{{pw}}`, `{pw}`,
// `[pw]`, `<pw>`, `%s` and `%(pw)s`.
const PASSWORD_PLACEHOLDER_RE =
  /#\{|\{\{|%s|%\(|^(?:<[^<>]*>|\[\w*\]|\{\w*\})$/u;

// `*_FILE` names a path that holds the value.
const FILE_POINTER_KEY_RE = /[_-]file$/iu;

export const isFilePointer = (key: string): boolean =>
  FILE_POINTER_KEY_RE.test(key);

/** Whether the password of a URL is in the file. */
export const isLiteralPassword = (password: string): boolean => {
  if (password === "" || PASSWORD_PLACEHOLDER_RE.test(password)) {
    return false;
  }

  return !password.includes(UNKNOWN) || hasSecretPart(password);
};

/**
 * The literal passwords in the URLs of a value whose variables are read already,
 * such as `postgres://app:pw@db`. A user name alone (`ssh://git@host`), an empty
 * password and a placeholder are not literal passwords.
 */
export const findUrlPasswords = (key: string, value: string): SecretPlace[] =>
  isFilePointer(key)
    ? []
    : findMatches(value, URL_USERINFO_RE).flatMap(
        ({ 0: url, groups, index }) => {
          const end = index + url.length - "@".length;
          const userinfo = groups?.userinfo ?? "";
          const colon = userinfo.indexOf(":");

          return colon !== -1 && isLiteralPassword(userinfo.slice(colon + 1))
            ? [{ end, start: end - userinfo.length + colon + 1 }]
            : [];
        }
      );

// Provider token prefixes: OpenAI-style `sk-`, Hugging Face `hf_`, GitHub
// `ghp_` and `github_pat_`, npm access tokens (`npm_`), AWS long-term (`AKIA`) and
// temporary (`ASIA`) access key ids, live Stripe keys, GitLab `glpat-`, Slack `xoxb-`
// and Google `AIza`. The boundary keeps a longer word that merely ends in a prefix,
// such as `task-`, out.
const PROVIDER_TOKEN_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9])sk-[\w-]{20,}/gu,
  /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{20,}/gu,
  /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}/gu,
  /(?<![A-Za-z0-9])github_pat_\w{20,}/gu,
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}(?![A-Za-z0-9])/gu,
  /(?<![A-Za-z0-9])A(?:KI|SI)A[0-9A-Z]{16}(?![0-9A-Z])/gu,
  /(?<![A-Za-z0-9])[rs]k_live_[A-Za-z0-9]{20,}/gu,
  /(?<![A-Za-z0-9])glpat-[\w-]{20,}/gu,
  /(?<![A-Za-z0-9])xox[abeprs]-[A-Za-z0-9-]{20,}/gu,
  /(?<![A-Za-z0-9])AIza[\w-]{35}(?![\w-])/gu,
];

const DIGIT = /\d/u;
const RANDOM_RUN = /[A-Za-z0-9]{16}/u;

// A random token this long has a digit and an unbroken run of characters.
// `ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxx` has no digit, `sk-learn-random-forest-v1`
// has no long run, and AWS documents its sample key id with an `EXAMPLE` suffix.
const isRealToken = (match: string): boolean =>
  DIGIT.test(match) && RANDOM_RUN.test(match) && !match.endsWith("EXAMPLE");

/** Where each provider token starts and ends in the text. */
export const findProviderTokens = (text: string): SecretPlace[] =>
  PROVIDER_TOKEN_PATTERNS.flatMap((regex) =>
    findMatches(text, regex).flatMap(({ 0: match, index }) =>
      isRealToken(match) ? [{ end: index + match.length, start: index }] : []
    )
  );

const PRIVATE_KEY_RE =
  /-----BEGIN (?:[A-Z]{1,12} ){0,2}PRIVATE KEY(?: BLOCK)?-----/gu;

const PRIVATE_KEY_END = "-----END";

// A line of the key, not the `...` of a sample.
const KEY_TEXT_RE = /[A-Za-z\d+/]{8}/u;

/** Where the text of each PEM private key starts and ends. */
export const findPrivateKeys = (text: string): SecretPlace[] => {
  const places: SecretPlace[] = [];
  let readTo = 0;

  for (const { 0: header, index } of findMatches(text, PRIVATE_KEY_RE)) {
    if (index >= readTo) {
      const start = index + header.length;
      const footer = text.indexOf(PRIVATE_KEY_END, start);
      const end = footer === -1 ? text.length : footer;
      const key = text.slice(start, end);

      readTo = end;

      if (KEY_TEXT_RE.test(key) && DIGIT.test(key)) {
        places.push({ end, start });
      }
    }
  }

  return places;
};

const hasQuery = (word: string): boolean => {
  const scheme = word.indexOf("://");
  const query = scheme === -1 ? -1 : word.indexOf("?", scheme);

  return query !== -1 && query < word.length - 1;
};

// `KEY=`, `KEY: ` and `"KEY":`. The tag of `auth:1.2` is no value.
const SETTING_RE =
  /(?<![\w.:@/-])(?<key>[\w.-]{1,64})(?:["']?=|(?::[ \t]|["']:)[ \t]{0,9})/gu;

const VALUE_RE = /^["']?[^\s;&|"'][^\s;&|"',]*/u;
const HEADER_VALUE_RE = /^["']?[^\s;&|"',]+(?:[ \t]+[^\s;&|"',]+)?/u;
const HEADER_KEY_RE = /^(?:proxy-)?authorization$/iu;
const SCHEME_RE = /[\w+.-]:\/\//u;
const MAX_VALUE_START = 256;

// A URL is no value of a secret, and `://` without a scheme is only text.
const isLiteral = (text: string): boolean =>
  !SCHEME_RE.test(text) && (text.includes("://") || isMaskedSecretValue(text));

const holdsSecretSetting = (value: string): boolean =>
  findMatches(value, SETTING_RE).some(({ 0: setting, groups, index }) => {
    const { key = "" } = groups ?? {};
    const start = index + setting.length;
    const text = value.slice(start, start + MAX_VALUE_START);
    const isHeader = HEADER_KEY_RE.test(key);

    return (
      (isHeader || isSecretKey(key)) &&
      isLiteral((isHeader ? HEADER_VALUE_RE : VALUE_RE).exec(text)?.[0] ?? "")
    );
  });

const CREDENTIAL_SIGNS: readonly ((value: string) => boolean)[] = [
  (value) => findMatches(value, URL_USERINFO_RE).length > 0,
  (value) => value.split(/\s/u).some(hasQuery),
  (value) => findProviderTokens(value).length > 0,
  (value) => findPrivateKeys(value).length > 0,
  holdsSecretSetting,
];

/**
 * Whether a value is a credential by itself, whatever its name is: a URL with a user or
 * a query, a token of a provider, a private key or `API_TOKEN=<value>`. The rules leave
 * such a value out, so what the masks hide must not decide it.
 */
export const isCredential = (value: string): boolean =>
  CREDENTIAL_SIGNS.some((isFound) => isFound(value));
