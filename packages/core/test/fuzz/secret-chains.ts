import type { Random } from "./random";
import { createRandom } from "./random";
import type { FuzzInput } from "./scan";

const SECRET_NAMES = [
  "DB_PASSWORD",
  "API_TOKEN",
  "JWT_SECRET",
  "SMTP_PASS",
  "apikey",
  "API_TOKEN_IMAGE",
  "PASSWORD_UID",
];

// The scanner calls only some of these a secret. Each `·` is where the value goes.
const VALUES = [
  "·",
  "·",
  "·7",
  "https://h.test/·",
  "/·/a",
  "·.txt",
  "acme/·",
  "acme/·:latest",
];

const DECLARATIONS: readonly ((name: string, value: string) => string)[] = [
  (name, value) => `ARG ${name}=${value}`,
  (name, value) => `ENV ${name}=${value}`,
  (name, value) => `ENV ${name} ${value}`,
  (name, value) => `ENV "${name}"="${value}"`,
  (name, value) => `ENV A=b \\\n  ${name}=${value}`,
  (name, value) => `ARG ${name}=\${${name}:-${value}}`,
];

const REFERENCES: readonly ((name: string) => string)[] = [
  (name) => `$${name}`,
  (name) => `\${${name}}`,
  (name) => `\${${name}:-a}`,
  (name) => `\${${name}:?no}`,
  (name) => `\${${name}:+$${name}}`,
  (name) => `\${NONE:-\${OTHER:-$${name}}}`,
];

interface Use {
  /** What stands in front of the value, so that a rule has a finding. */
  front: string;
  /** The instructions, with `~` where the last variable goes. */
  lines: string;
}

const USES: readonly Use[] = [
  { front: "0:", lines: "USER ~" },
  { front: "https://h.test/", lines: "ADD ~ /a\nUSER 1" },
  { front: "https://me@h.test/", lines: "ADD --checksum= x ~ /a\nUSER 1" },
  { front: "acme/", lines: "FROM ~\nUSER 1" },
  { front: "acme/auth:", lines: "FROM ~ AS app\nUSER 1" },
  { front: "node:", lines: "FROM ~ AS app\nUSER 1" },
];

// How the lines with the secret come before those that use it.
const STAGES: readonly ((before: string, after: string) => string)[] = [
  (before, after) => `FROM a:1\n${before}\n${after}`,
  (before, after) => `FROM a AS b\n${before}\nFROM b\n${after}`,
  (before, after) => `FROM a AS s\n${before}\nFROM s AS 1\nFROM 1\n${after}`,
  (before, after) => `ARG I=B\nFROM a AS b\n${before}\nFROM \${I}\n${after}`,
  (before, after) =>
    `ARG DB_PASSWORD=b\nARG I=$DB_PASSWORD\nFROM a AS b\n${before}\nFROM $I\n${after}`,
];

// What a message quotes as it is written, or from a variable with any name.
const LINES: readonly (readonly [FuzzInput["kind"], string])[] = [
  ["dockerfile", "FROM acme/auth:latest AS app\nUSER 1"],
  ["dockerfile", "FROM acme/auth:· AS app\nUSER 1"],
  ["dockerfile", "FROM acme/auth-·:latest\nUSER 1"],
  ["dockerfile", "ARG I=acme/auth:·\nFROM $I AS app\nUSER 1"],
  ["dockerfile", "ARG I=·\nFROM $I/auth:latest\nUSER 1"],
  ["dockerfile", "FROM a:1\nCOPY --from=acme/token:latest /a /a\nUSER 1"],
  ["dockerfile", "FROM a:1\nADD https://h.test/API_TOKEN/· /a\nUSER 1"],
  ["compose", 'services: {web: {image: "acme/auth:·"}}\n'],
  ["compose", `services: {web: {image: "\${I:-acme/auth:·}"}}\n`],
];

// A name that no secret has.
const PLAIN_NAME = "SUFFIX";

const LETTERS = "bcdfghjkmnpqrstvwxz";
const HEX = "0123456789abcdef";

const createText = (random: Random, letters: string, length: number): string =>
  Array.from({ length }, () =>
    letters.charAt(random.below(letters.length))
  ).join("");

const DECLARES_RE = /^(?:ARG|ENV) /gmu;
const ENV_RE = /^ENV /gmu;

const isBase = ({ lines }: Use): boolean => lines.startsWith("FROM");

const throughBuild = (random: Random, name: string, value: string): string => {
  const use = random.pick(USES);
  const passed = `${use.front}\${${name}:-${value}}`;
  const last = random.pick(REFERENCES)("U");

  const dockerfile = [
    ...(isBase(use) ? [] : ["FROM a:1"]),
    "ARG U",
    ...use.lines.replace("~", () => last).split("\n"),
  ];

  const entry = JSON.stringify(`U=${passed}`);

  const args = random.chance(0.5)
    ? `{U: ${JSON.stringify(passed)}}`
    : `[${entry}]`;

  return [
    "services:",
    "  web:",
    "    build:",
    "      context: .",
    `      args: ${args}`,
    "      dockerfile_inline: |",
    ...dockerfile.map((line) => `        ${line.replaceAll("$", () => "$$")}`),
    "",
  ].join("\n");
};

const throughStages = (random: Random, name: string, value: string): string => {
  const use = random.pick(USES);
  const isInside = random.chance(0.6);
  const front = isInside ? use.front : "";
  const declaration = random.pick(DECLARATIONS)(name, value);
  const links = `ENV U=${front}${random.pick(REFERENCES)(name)}\nARG V=$U`;
  const last = random.pick(REFERENCES)("V");

  const lines = use.lines.replace("~", () =>
    isInside ? last : use.front + last
  );

  if (isBase(use)) {
    const declared = `${declaration}\n${links}`.replaceAll(ENV_RE, "ARG ");

    return `${declared}\n${lines}\n`;
  }

  const [before, after] = random.chance(0.5)
    ? [declaration, `${links}\n${lines}`]
    : [`${declaration}\n${links}`, lines];

  const run = random.chance(0.4)
    ? before.replaceAll(DECLARES_RE, "ONBUILD $&")
    : before;

  return `${random.pick(STAGES)(run, after)}\n`;
};

/**
 * A file whose value, `word`, reaches a USER, an ADD or a FROM through variables, stages,
 * triggers or the arguments of a build. It is a canary when it stands under the name of
 * a secret there. In a fifth of the files a message can quote it as it is written.
 */
export const secretChainAt = (
  seed: number,
  index: number
): FuzzInput & { word: string } => {
  const random = createRandom(seed, index);

  const word = random.chance(0.3)
    ? createText(random, HEX, random.pick([32, 40, 64]))
    : createText(random, LETTERS, 9);

  if (random.chance(0.2)) {
    const [kind, line] = random.pick(LINES);

    return { content: line.replace("·", () => word), kind, word };
  }

  const isSecret = random.chance(0.7);
  const name = isSecret ? random.pick(SECRET_NAMES) : PLAIN_NAME;
  const value = random.pick(VALUES).replace("·", () => word);
  const isBuild = random.chance(0.3);

  return {
    canaries: isSecret ? [word] : [],
    content: (isBuild ? throughBuild : throughStages)(random, name, value),
    kind: isBuild ? "compose" : "dockerfile",
    word,
  };
};

const QUOTED_RE = /'[^']*'/gu;

/** The texts that some messages quote, with `·` for the value. */
export const quotedTexts = (
  messages: readonly string[],
  word: string
): string[] => messages.join("\n").replaceAll(word, "·").match(QUOTED_RE) ?? [];
