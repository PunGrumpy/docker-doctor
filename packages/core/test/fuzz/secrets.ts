import type { Random } from "./random";
import type { FuzzInput } from "./scan";

/** Stands for a secret in the corpus. Each one gets its own random value. */
const MARKER = "<SECRET>";

const LETTERS = "abcdefghijkmnpqrstuvwxyz23456789";
const VALUE_LENGTH = 18;

const KEY = String.raw`(?:DB_PASSWORD|API_TOKEN|JWT_SECRET|API_KEY|SMTP_PASS|AWS_ACCESS_KEY|POSTGRES_PASSWORD|TOKEN)`;

// The spellings in which a value is a secret whatever stands around it. A
// mutation may cut the value off from its key, and printing it is no leak then.
const SECRET_SPELLINGS = [
  String.raw`(?<![^\s"'[,])${KEY}=["']?(?:\$\{${KEY}:?-${MARKER}\}|${MARKER})`,
  String.raw`(?<![^\n])(?:ONBUILD )?ENV[ \t]+${KEY}[ \t]+(?:\$\{A:-\$\{B:-${MARKER}\}\}|${MARKER})`,
  String.raw`(?:(?<![^\n])[ \t]*(?:- )?|[{,][ \t]*)${KEY}:[ \t]+["']?(?:\$\{${KEY}:?-${MARKER}\}|(?:\$\$)?${MARKER})`,
  String.raw`(?<![^\n])[ \t]*${KEY}:[ \t]+[|>][-+2]*\n[ \t]+${MARKER}`,
  String.raw`(?<![^\n])[ \t]*ARG PG=${MARKER}\n[ \t]*ENV PGPASSWORD=\$\$PG(?![^\n])`,
  String.raw`(?<![^\n])[ \t]*- DSN=Pwd=${MARKER};`,
  `postgres://app:${MARKER}@db`,
  String.raw`(?<![^\n])ADD[ \t]+https://app:${MARKER}@example\.com/`,
  String.raw`(?<![^\n])# escape=https://example\.com\?token=${MARKER}(?![^\n])`,
  `curl -u app:${MARKER} `,
  `"Authorization: Bearer ${MARKER}"`,
  `npm config set //registry\\.npmjs\\.org/:_authToken ${MARKER}`,
  `echo "root:${MARKER}" \\| chpasswd`,
  ` --(?:password|requirepass) +${MARKER}`,
  ` --api-key=${MARKER}`,
  ` sshpass -p ${MARKER} `,
  ` docker login -u me -p ${MARKER}`,
  ` redis-cli -a ${MARKER} `,
  ` mysql -u root -p${MARKER} `,
].map((source) => new RegExp(source, "gu"));

const BACKTICK_ESCAPE =
  /^\uFEFF?(?:[ \t]*#.*\n)*?[ \t]*#[ \t]*escape[ \t]*=[ \t]*`/iu;

const CONTINUATIONS = {
  "\\": /(?<!\\)\\[ \t]*\r?\n(?:[ \t]*(?:#.*)?\r?\n)*/gu,
  "`": /(?<!`)`[ \t]*\r?\n(?:[ \t]*(?:#.*)?\r?\n)*/gu,
};

// Docker takes a continuation out of the text, so a key may go on behind it.
const joinContinuations = (content: string): string =>
  content.replaceAll(
    CONTINUATIONS[BACKTICK_ESCAPE.test(content) ? "`" : "\\"],
    ""
  );

/** The input with only the canaries that still stand where a secret does. */
export const keepExposedCanaries = (input: FuzzInput): FuzzInput => {
  const { canaries = [], content, kind } = input;

  if (canaries.length === 0) {
    return { content, kind };
  }

  const text = kind === "dockerfile" ? joinContinuations(content) : content;

  const exposed = canaries.filter((canary) => {
    let rest = text.replaceAll(canary, MARKER);

    for (const spelling of SECRET_SPELLINGS) {
      rest = rest.replaceAll(spelling, "");
    }

    return content.includes(canary) && !rest.includes(MARKER);
  });

  return exposed.length > 0
    ? { canaries: exposed, content, kind }
    : { content, kind };
};

export const createCanary = (random: Random): string =>
  Array.from({ length: VALUE_LENGTH }, () =>
    LETTERS.charAt(random.below(LETTERS.length))
  ).join("");

export const plantCanaries = (
  { content, kind }: FuzzInput,
  random: Random
): FuzzInput => {
  const canaries: string[] = [];

  const planted = content.replaceAll(MARKER, () => {
    const canary = createCanary(random);

    canaries.push(canary);

    return canary;
  });

  return keepExposedCanaries({ canaries, content: planted, kind });
};
