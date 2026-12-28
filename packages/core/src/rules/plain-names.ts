import { isPairName } from "./connection-secrets";
import { looksSecret } from "./redact-secrets";
import { isMixed } from "./secret-keywords";

// `${AUTH_IMAGE:-acme/auth}` and `${TOKEN_SERVICE_TAG:-latest}` give a part of an image,
// and `TOKEN_UID` a user.
const NAME_OF_A_NAME_RE =
  /[_-](?:gid|image|img|registry|repo|repository|tag|uid|version)$/iu;

/** Whether what stands behind a name in a message can be a secret. */
export const isSecretName = (name: string): boolean =>
  looksSecret(name) && !NAME_OF_A_NAME_RE.test(name);

const TAG_RE =
  /:(?:\$\{\w{1,64}:?-)?(?<tag>[\w.-]{1,64})\}{0,9}(?:$|@sha256:|\s+as\s)/iuy;

const VERSION_RE = /^v?\d{1,2}(?:\.\d{1,3}){0,3}$/iu;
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

const VARIANT_NUMBER_RE = /[\d.]{1,6}$/u;

/**
 * Whether the colon at this place has a tag behind it that names a release, as in
 * `auth:latest`, `auth:1.2-bookworm AS app` and `auth:${TAG:-latest}`. Any other tag
 * could be the value of `auth`.
 */
export const isTagAt = (text: string, at: number): boolean => {
  TAG_RE.lastIndex = at;

  const [release = "", ...variants] =
    TAG_RE.exec(text)?.groups?.tag?.toLowerCase().split("-") ?? [];

  return (
    (RELEASES.has(release) || VERSION_RE.test(release)) &&
    variants.every((variant) =>
      VARIANTS.has(variant.replace(VARIANT_NUMBER_RE, ""))
    )
  );
};

const LONG_WORD_RE = /(?<![A-Za-z\d]|sha256:)[A-Za-z\d]{16,}/gu;

/** The long words that mix letters and digits as a random value does. */
export const findRandomWords = (text: string): string[] =>
  (text.match(LONG_WORD_RE) ?? []).filter(isMixed);

const NAME_WORDS_RE =
  /assembly|backend|builder|client|controller|frontend|gateway|handler|kubernetes|manager|operator|postgres|processor|reader|server|service|worker|writer/iu;

/**
 * Whether a long word is a name, such as `KubernetesOperator2Worker`. A random value of
 * 32 characters has one of these words by a chance of less than one in a million.
 */
export const isWordyName = (word: string): boolean => NAME_WORDS_RE.test(word);

const ON_HOST_RE =
  /^(?:localhost|[\w-]+(?:\.[\w-]+)+)(?::\d{1,5})?\/[\w./-]+(?::latest)?$/u;

const REPOSITORY_RE = /^[a-z\d][a-z\d._/-]*(?<tag>:latest)?$/u;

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
  if (!isSecretName(name) && !isPairName(name)) {
    return true;
  }

  const repository = REPOSITORY_RE.exec(image);
  const isBare = !image.includes("/") && repository?.groups?.tag === undefined;

  return (
    ON_HOST_RE.test(image) ||
    (repository !== null && (takesBareName || !isBare))
  );
};
