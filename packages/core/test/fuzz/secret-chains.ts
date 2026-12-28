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
  "TOKEN_TAG",
];

// The scanner calls only some of these a secret. Each `·` is where the value goes.
const VALUES = [
  "·",
  "·",
  "·7",
  "$·",
  "https://h.test/·",
  "/·/a",
  "·.txt",
  "acme/·",
  "acme/·:latest",
];

// `${SMTP_PASS-·}` shows the value: it reads as one word, which does not end in `PASS`.
const LINE_NAMES = SECRET_NAMES.filter((name) => name !== "SMTP_PASS");

// Each `~` is where the name goes, in a line that a message can quote as it stands.
const LINES: readonly (readonly [FuzzInput["kind"], string])[] = [
  ["dockerfile", `FROM \${~-·} AS app\nUSER 1`],
  ["dockerfile", `FROM \${~:-·}/auth:latest\nUSER 1`],
  ["dockerfile", "FROM acme/~:· AS app\nUSER 1"],
  ["dockerfile", "FROM --platform=~ ·:latest AS app\nUSER 1"],
  ["dockerfile", "ARG X=·\nFROM acme/~/$X\nUSER 1"],
  ["dockerfile", `FROM a:1\nCOPY . .\nRUN npm install \${~-·:latest}\nUSER 1`],
  [
    "dockerfile",
    "FROM a:1\nCOPY . .\nRUN --mount=type=secret,id=~,src=· npm install\nUSER 1",
  ],
  ["dockerfile", "FROM a:1\nADD ~ /·\nUSER 1"],
  ["compose", `services: {web: {image: "\${~:-acme/·:latest}"}}`],
  ["compose", `services: {web: {image: "acme/web:\${~:-·}"}}`],
  ["compose", `services: {web: {image: "acme/~:·:latest"}}`],
  ["compose", `services: {web: {image: "a:1", user: "0:\${~:-·}"}}`],
  ["compose", `services: {web: {image: "a:1", volumes: ["/srv/~/·:/x"]}}`],
];

const DECLARATIONS: readonly ((name: string, value: string) => string)[] = [
  (name, value) => `ARG ${name}=${value}`,
  (name, value) => `ENV ${name}=${value}`,
  (name, value) => `ENV ${name} ${value}`,
  (name, value) => `ENV "${name}"="${value}"`,
  (name, value) => `ENV A=b ${name}=${value}`,
  (name, value) => `ENV A=b \\\n  ${name}=${value}`,
  (name, value) => `ARG ${name}=\${${name}:-${value}}`,
];

const REFERENCES: readonly ((name: string) => string)[] = [
  (name) => `$${name}`,
  (name) => `\${${name}}`,
  (name) => `\${${name}:-a}`,
  (name) => `\${${name}:?no}`,
  (name) => `\${${name}:+$${name}}`,
  (name) => `\${NONE:-$${name}}`,
];

// Some have a word in them that names a secret.
const WRITTEN: readonly ((name: string) => string)[] = [
  ...REFERENCES,
  (name) => `\${${name}:?auth}`,
  (name) => `\${${name}:?the token}`,
  (name) => `\${${name}:-auth}`,
  (name) => `\${auth:-$${name}}`,
];

const LAST_NAMES = ["U", "U", "AUTH_IMAGE", "TOKEN_TAG", "PASSWORD_UID"];

interface Use {
  /** What stands in front of the value, so that a rule has a finding. */
  front: string;
  /** The instructions, with `~` where the last variable goes. */
  lines: string;
}

const USES: readonly Use[] = [
  { front: "0:", lines: "USER ~" },
  { front: "root:", lines: "USER ~" },
  { front: "https://h.test/", lines: "ADD ~ /a\nUSER 1" },
  { front: "https://h.test/", lines: "ADD --checksum= ~ /a\nUSER 1" },
  { front: "acme/", lines: "FROM ~\nUSER 1" },
  { front: "node:", lines: "FROM ~ AS app\nUSER 1" },
];

// How the lines with the secret come before those that use it.
const STAGES: readonly ((before: string, after: string) => string)[] = [
  (before, after) => `FROM a:1\n${before}\n${after}`,
  (before, after) => `FROM a AS b\n${before}\nFROM b\n${after}`,
  (before, after) =>
    `FROM a AS b\n${before}\nFROM b AS c\nRUN x\nFROM c\n${after}`,
  (before, after) => `FROM a AS s\n${before}\nFROM s AS 1\nFROM 1\n${after}`,
  (before, after) => `ARG I=B\nFROM a AS b\n${before}\nFROM \${I}\n${after}`,
  (before, after) =>
    `ARG DB_PASSWORD=b\nARG I=$DB_PASSWORD\nFROM a AS b\n${before}\nFROM $I\n${after}`,
];

const LETTERS = "bcdfghjkmnpqrstvwxz";

const HEX = "0123456789abcdef";

const createText = (random: Random, letters: string, length: number): string =>
  Array.from({ length }, () =>
    letters.charAt(random.below(letters.length))
  ).join("");

const createWord = (random: Random): string =>
  random.chance(0.3)
    ? createText(random, HEX, random.pick([32, 40, 64]))
    : createText(random, LETTERS, 9);

const DECLARES_RE = /^(?:ARG|ENV) /gmu;
const ENV_RE = /^ENV /gmu;

const isBase = ({ lines }: Use): boolean => lines.startsWith("FROM");

const escapeDollars = (text: string): string =>
  text.replaceAll("$", () => "$$");

const throughBuild = (random: Random, value: string): string => {
  const use = random.pick(USES);
  const name = random.pick(LAST_NAMES);
  const written = random.pick(WRITTEN)(name);
  const secret = random.pick(SECRET_NAMES);
  const passed = `${use.front}\${${secret}:-${escapeDollars(value)}}`;

  const dockerfile = [
    ...(isBase(use) ? [] : ["FROM a:1"]),
    `ARG ${name}`,
    ...use.lines.replace("~", () => written).split("\n"),
  ];

  return [
    "services:",
    "  web:",
    "    build:",
    "      context: .",
    `      args: {${name}: ${JSON.stringify(passed)}}`,
    "      dockerfile_inline: |",
    ...dockerfile.map((line) => `        ${escapeDollars(line)}`),
    "",
  ].join("\n");
};

const throughStages = (random: Random, value: string): string => {
  const use = random.pick(USES);
  const secret = random.pick(SECRET_NAMES);
  const last = random.pick(LAST_NAMES);
  const reference = random.pick(REFERENCES)(secret);
  const written = random.pick(WRITTEN)(last);
  const isInside = random.chance(0.6);
  const declaration = random.pick(DECLARATIONS)(secret, value);
  const link = `ENV U=${isInside ? use.front : ""}${reference}`;
  const links = last === "U" ? link : `${link}\nARG ${last}=$U`;

  const lines = use.lines.replace("~", () =>
    isInside ? written : use.front + written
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
 * A file with a value under the name of a secret. It stands in a line that a message can
 * quote, or it reaches a USER, an ADD or a FROM through variables, stages, triggers or the
 * arguments of a build.
 */
export const secretChainAt = (seed: number, index: number): FuzzInput => {
  const random = createRandom(seed, index);
  const word = createWord(random);

  if (random.chance(0.25)) {
    const [kind, line] = random.pick(LINES);
    const name = random.pick(LINE_NAMES);

    return {
      canaries: [word],
      content: `${line.replace("~", () => name).replace("·", () => word)}\n`,
      kind,
    };
  }

  const value = random.pick(VALUES).replace("·", () => word);
  const isBuild = random.chance(0.3);

  return {
    canaries: [word],
    content: (isBuild ? throughBuild : throughStages)(random, value),
    kind: isBuild ? "compose" : "dockerfile",
  };
};
