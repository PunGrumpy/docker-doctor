import { isPairName } from "./connection-secrets";
import { looksSecret } from "./redact-secrets";
import { isMixed } from "./secret-keywords";

// `$NPM_TOKEN` names a secret that is not in the file. `$kR4t9` can be one that is.
export const REFERENCE_RE = /\$(?:[A-Z_][A-Z\d_]*(?!\w)|\{[A-Z_][A-Z\d_]*\})/gu;

const TAG_RE =
  /:(?:\$\{\w{1,64}:?-)?(?<tag>[\w.-]{1,64})\}{0,9}(?:$|@sha256:)/iuy;

// The name in front of the tag is the last part of a path.
const BEHIND_PATH_RE = /(?<=\/[\w.${}-]{1,128}):/uy;

// More digits than this can be a password.
const VERSION_RE = /^v?\d{1,2}(?:\.\d{1,2}){0,2}$/iu;
const RELEASES = new Set(["edge", "latest", "lts", "nightly", "stable"]);

const VARIANTS = new Set([
  "alpha",
  "alpine",
  "apache",
  "beta",
  "bookworm",
  "bullseye",
  "buster",
  "debian",
  "focal",
  "fpm",
  "jammy",
  "jdk",
  "jre",
  "noble",
  "rc",
  "slim",
  "trixie",
  "ubi",
  "ubuntu",
]);

const VARIANT_NUMBER_RE = /\d{1,2}(?:\.\d{1,2})?$/u;
const MAX_VARIANTS = 2;

const isReleaseTag = (tag: string): boolean => {
  const [release = "", ...variants] = tag.toLowerCase().split("-");

  return (
    (RELEASES.has(release) || VERSION_RE.test(release)) &&
    variants.length <= MAX_VARIANTS &&
    variants.every((variant) =>
      VARIANTS.has(variant.replace(VARIANT_NUMBER_RE, ""))
    )
  );
};

/**
 * Whether the colon at this place has a tag behind it that names a release, as in
 * `auth:latest`, `acme/auth:1.2-bookworm` and `acme/auth:${TAG:-latest}`. Any other tag
 * could be the value of `auth`, and so could a number behind a name without a path.
 */
export const isTagAt = (text: string, at: number): boolean => {
  TAG_RE.lastIndex = at;
  BEHIND_PATH_RE.lastIndex = at;

  const tag = TAG_RE.exec(text)?.groups?.tag ?? "";

  return BEHIND_PATH_RE.test(text)
    ? isReleaseTag(tag)
    : RELEASES.has(tag.toLowerCase());
};

const LONG_WORD_RE = /(?<![A-Za-z\d]|sha256:)[A-Za-z\d]{16,}/gu;

/** The long words that mix letters and digits as a random value does. */
export const findRandomWords = (text: string): string[] =>
  (text.match(LONG_WORD_RE) ?? []).filter(isMixed);

const ON_HOST_RE =
  /^(?:localhost|[\w-]+(?:\.[\w-]+)+)(?::\d{1,5})?\/[\w./-]+$/u;

const REPOSITORY_RE = /^[a-z\d][a-z\d._/-]*$/u;

/** Whether a text has the path or the release that a bare word has not. */
export const readsAsImage = (image: string): boolean => {
  const slash = image.lastIndexOf("/");
  const colon = image.indexOf(":", slash + 1);
  const name = colon === -1 ? image : image.slice(0, colon);

  return (
    (ON_HOST_RE.test(name) || REPOSITORY_RE.test(name)) &&
    (colon === -1 ? slash !== -1 : isReleaseTag(image.slice(colon + 1)))
  );
};

const readsAsId = (value: string): boolean => /^\d{1,5}$/u.test(value);

// `${AUTH_IMAGE:-acme/auth}` and `${TOKEN_SERVICE_TAG:-latest}` give a part of an image,
// and `TOKEN_UID` a user. The name alone does not settle it, as a password can stand
// under `API_TOKEN_IMAGE` too.
const NAMES_OF_NAMES: readonly (readonly [
  name: RegExp,
  reads: (value: string) => boolean,
])[] = [
  [/[_-](?:gid|uid)$/iu, readsAsId],
  [/[_-](?:image|img|repo|repository)$/iu, readsAsImage],
  [/[_-](?:tag|version)$/iu, isReleaseTag],
];

/** Whether a value is the name that the name in front of it asks for. */
export const isPlainValue = (name: string, value: string): boolean =>
  NAMES_OF_NAMES.some(([regex, reads]) => regex.test(name) && reads(value));

const namesAName = (name: string): boolean =>
  NAMES_OF_NAMES.some(([regex]) => regex.test(name));

/** Whether what stands behind a name in a message can be nothing but a secret. */
export const isSecretName = (name: string): boolean =>
  looksSecret(name) && !namesAName(name);

// The rest of the text, since more behind the value can be a part of it.
const VALUE_RE = /(?::-|=|:\s?)(?<value>[\w./:${}-]{1,255})$/uy;
const DEFAULT_RE = /\$\{\w{1,64}:?-|\}/gu;

/** The same for the value behind the name that ends at this place. */
export const isPlainValueAt = (
  text: string,
  name: string,
  end: number
): boolean => {
  if (!namesAName(name)) {
    return false;
  }

  VALUE_RE.lastIndex = end;

  const value = VALUE_RE.exec(text)?.groups?.value;

  return (
    value !== undefined && isPlainValue(name, value.replaceAll(DEFAULT_RE, ""))
  );
};

/**
 * Whether an image may show under a name of the file. `DB_PASSWORD` has a password for
 * its value, so only what reads as an image shows under it. A bare word can be either,
 * and it shows where nothing but an image goes, as in `image: nginx`.
 */
export const isImageUnder = (
  name: string,
  image: string,
  { takesBareName }: { takesBareName: boolean }
): boolean => {
  if (!looksSecret(name) && !isPairName(name)) {
    return true;
  }

  return readsAsImage(image) || (takesBareName && REPOSITORY_RE.test(image));
};
