// The names and values that version 0.13.0 takes for secrets. A fingerprint is a hash of
// a line with these masked, and saved baselines hold the hashes. The rules and the mask
// for output learn new names in `rules/secret-keywords.ts`. This list stays as it is.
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
];

const SECRET_KEY_RES = [
  new RegExp(`(?:^|[_-])(?:${CREDENTIAL_KEY_WORDS.join("|")})[_-]key$`, "iu"),
  /passw(?:or)?d(?:[_-]|$)/iu,
  /(?:^|[_-])(?:pword|psw)(?:[_-]|$)/iu,
  /[_-]pass$/iu,
  /(?:^|[_-])credentials?(?:[_-]|$)/iu,
  /(?:^|[_-])(?:secret|api_key|apikey|private_key|auth|pat)(?:[_-]|$)/iu,
];

const DESCRIPTOR_WORDS = [
  ["file", "path", "dir", "sock", "socket", "ttl", "timeout", "seconds"],
  ["minutes", "hours", "days", "expire", "expires", "expiry", "expiration"],
  ["expires?[_-]in", "length", "limit", "budget", "count", "attempts", "size"],
  ["name", "type", "mode", "driver", "method", "policy", "provider"],
  ["algorithm", "enabled", "disabled"],
].flat();

const DESCRIPTOR_RE = new RegExp(
  `[_-](?:${DESCRIPTOR_WORDS.join("|")})$`,
  "iu"
);

const PUBLIC_RE = /(?:^|[_-])public(?:[_-]|$)/iu;
const TOKEN_RE = /(?:^|[_-])token(?:[_-]|$)/iu;
const TOKEN_BOUND_RE = /^(?:max|min)[_-]tokens?(?:[_-]|$)/iu;
const CAMEL_BOUNDARY_RE = /(?<=[a-z0-9])(?=[A-Z])/gu;

const isDescriptor = (name: string): boolean =>
  DESCRIPTOR_RE.test(name) || PUBLIC_RE.test(name);

const isTokenName = (name: string): boolean =>
  TOKEN_RE.test(name) && !TOKEN_BOUND_RE.test(name);

const isSecretName = (name: string): boolean =>
  !isDescriptor(name) &&
  (isTokenName(name) || SECRET_KEY_RES.some((regex) => regex.test(name)));

/** Whether the mask of a fingerprint hides the value under this key. */
export const isSubjectSecretKey = (key: string): boolean =>
  isSecretName(key) ||
  isSecretName(key.replaceAll(CAMEL_BOUNDARY_RE, "_").replaceAll("-", "_"));

const CREDENTIAL_FREE_URL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^@/\s]*(?:\/|$)/iu;
const SWITCH_RE = /^(?:true|false|yes|no|on|off|0|1)$/iu;
const SURROUNDING_QUOTES_RE = /^(?<quote>["'])(?<inner>.*)\k<quote>$/su;
const DEFAULT_RE = /^\$\{[A-Za-z_]\w*:?-(?<fallback>.*)\}$/su;
const ESCAPED_DOLLARS_RE = /^(?:\$\$)+/u;

const NESTED_DEFAULT_RE =
  /\$\{[A-Za-z_]\w*:?-(?<fallback>(?:[^}$]|\$(?!\{))*)\}/gu;

const MAX_NESTING_PASSES = 10;

const applyDefaults = (value: string): string => {
  let current = value;

  for (let pass = 0; pass < MAX_NESTING_PASSES; pass += 1) {
    const next = current.replaceAll(NESTED_DEFAULT_RE, "$<fallback>");

    if (next === current) {
      break;
    }

    current = next;
  }

  return current;
};

const withoutQuotesAndDefault = (value: string): string => {
  const unquoted = SURROUNDING_QUOTES_RE.exec(value)?.groups?.inner ?? value;
  const fallback = DEFAULT_RE.exec(unquoted)?.groups?.fallback;

  if (fallback === undefined) {
    return unquoted;
  }

  const resolved = applyDefaults(fallback);

  return resolved.includes("}") ? unquoted : resolved;
};

/** Whether the mask of a fingerprint hides this value under a secret key. */
export const isSubjectSecretValue = (value: string): boolean => {
  const text = withoutQuotesAndDefault(value).replace(ESCAPED_DOLLARS_RE, "");

  return (
    text !== "" &&
    !text.startsWith("$") &&
    !SWITCH_RE.test(text) &&
    !CREDENTIAL_FREE_URL_RE.test(text)
  );
};

/** Whether a text with the prefix of a provider token is a real one. */
export const isSubjectToken = (token: string): boolean =>
  /\d/u.test(token) &&
  /[A-Za-z0-9]{16}/u.test(token) &&
  !token.endsWith("EXAMPLE");
