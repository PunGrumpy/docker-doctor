import type { Random } from "./random";
import { createRandom } from "./random";
import type { FuzzInput } from "./scan";

// Each `·` is where the password goes.
const SETTINGS = [
  "DB_PASSWORD=·",
  "API_TOKEN: ·",
  "DSN=Server=db;Pwd=·",
  "x --password ·",
  "pwd ·",
];

const PASSWORDS: readonly ((first: string, second: string) => string)[] = [
  (first, second) => `${first} ${second}`,
  (first, second) => `${first};${second}`,
  (first, second) => `${first},${second}`,
  (first, second) => `${first}, ${second}`,
  (first, second) => `${first}$${second}`,
  (first, second) => `$${first} ${second}`,
  (first) => `$${first}`,
];

// The value behind a name that a rule reports.
const ENTRY_VALUE = ["notareal", "1"].join("");

// Each `~` is where a setting with a password goes. A rule quotes it there.
const DOCKERFILES = [
  "FROM a\n# docker-doctor-ignore no-root-user -- ~\nUSER root",
  "FROM a\n# docker-doctor-ignore ~\nUSER root",
  '# syntax="~"\nFROM a',
  'FROM "~"',
  'FROM a AS "~"\nCOPY . .\nRUN npm install\nFROM "~"',
  'ARG I="~"\nFROM $I',
  'ARG I="app;~"\nFROM a:1$I\nFROM $I:latest',
  'FROM a\nARG U="https://h.test/~"\nADD $U /a',
  'FROM a\nADD "https://h.test/~" /a',
  'FROM a\nADD x "/~"',
  'FROM a\nCOPY --from="~:latest" /a /a',
  'FROM a\nARG A=root\nUSER "$A:~"',
  'FROM a\nARG A="root:~"\nUSER $A',
  `FROM a\nENV "~"=${ENTRY_VALUE}`,
  'FROM a\nWORKDIR "~"',
  "FROM a\nCOPY . .\nRUN X='~' npm install",
  "FROM a\nCOPY . .\nRUN npm install --x '~'",
];

const SERVICE = "services:\n  app:\n    ";

const COMPOSE_FILES = [
  `${SERVICE}privileged: true # docker-doctor-ignore no-privileged-service -- ~`,
  `${SERVICE}image: "~"`,
  `${SERVICE}image: "\${I:-~}"`,
  `${SERVICE}models: ["~", "~"]`,
  `${SERVICE}cap_add: ["~", "ALL"]`,
  `${SERVICE}devices: ["/dev/mem:~"]`,
  `${SERVICE}devices: ["/dev/mem:/dev/mem:~"]`,
  `${SERVICE}volumes: ["/etc:~"]`,
  `${SERVICE}volumes: ["/etc/~:/a"]`,
  `${SERVICE}volumes: ["/srv/~:/a"]`,
  `${SERVICE}volumes: ["\${H:-/srv/~}:/a"]`,
  `${SERVICE}volumes: ["/run/~/docker.sock:/a"]`,
  `${SERVICE}user: "root:~"`,
  `${SERVICE}user: "\${U:-root:~}"`,
  `${SERVICE}environment: {"~": ${ENTRY_VALUE}}`,
  `${SERVICE}build: {context: ., args: {"~": ${ENTRY_VALUE}}}`,
  `${SERVICE}build: {context: ., args: {BUILDKIT_SYNTAX: "~"}}`,
  `${SERVICE}build: {context: ., additional_contexts: {"~": "docker-image://a"}}`,
  `${SERVICE}build: {context: ., additional_contexts: {a: "docker-image://~"}}`,
  `${SERVICE}volumes: ["~:/a"]\nvolumes:\n  "~":\n    driver_opts: {type: none, o: bind, device: "/etc"}`,
  `${SERVICE}volumes: ["a:/a"]\nvolumes:\n  a:\n    driver_opts: {type: none, o: bind, device: "/etc/~"}`,
  `${SERVICE}configs: ["~"]\nconfigs: {"~": {file: /etc}}`,
  `${SERVICE}configs: [a]\nconfigs: {a: {file: "/etc/~"}}`,
  `${SERVICE}models: [a]\nmodels: {a: {model: "~"}}`,
  `${SERVICE}models: [a]\nmodels: {a: {model: "\${M:-~}"}}`,
  `${SERVICE}models: ["~"]\nmodels: {"~": {model: ai/a}}`,
  `${SERVICE}depends_on: ["~"]\n  "~": {image: "a:1"}`,
  `${SERVICE}volumes_from: ["~"]\n  "~": {image: "a:1", volumes: ["/var/run/docker.sock:/a"]}`,
  `${SERVICE}network_mode: "service:~"\n    image: ollama/ollama\n  "~": {image: "a:1", ports: ["11434:11434"]}`,
  `services:\n  "~": {image: a, privileged: true, cap_add: [ALL, ALL], environment: {API_TOKEN: ${ENTRY_VALUE}}}`,
  `services:\n  "~": {build: {context: ., dockerfile_inline: "FROM a"}}`,
  `services:\n  "~": {build: {context: ., dockerfile_inline: "FRO a"}}`,
  `services:\n  "~": {build: {context: ., args: {U: root}, dockerfile_inline: "FROM a:1\\nARG U\\nUSER $$U"}}`,
];

// Each `·` is where the password goes. Its name stands in another place, and a message
// can quote the password without it.
const NAMED_ELSEWHERE: readonly (readonly [FuzzInput["kind"], string])[] = [
  [
    "compose",
    `${SERVICE}build: {context: ., additional_contexts: {DB_PASSWORD: "docker-image://·"}}`,
  ],
  [
    "compose",
    `${SERVICE}build: {context: ., additional_contexts: ["pwd=docker-image://·"]}`,
  ],
  ["dockerfile", 'ARG DB_PASSWORD="·"\nARG I="a/$DB_PASSWORD"\nFROM $I'],
  ["dockerfile", 'ARG DB_PASSWORD="·"\nARG I="a:$DB_PASSWORD"\nFROM $I'],
  [
    "dockerfile",
    'FROM a\nARG API_TOKEN="·"\nARG U="https://h.test/$API_TOKEN"\nADD $U /a',
  ],
  ["dockerfile", 'FROM a\nENV API_TOKEN="·"\nARG U="root:$API_TOKEN"\nUSER $U'],
];

const LETTERS = "bcdfghjkmnpqrstvwxz";

const createWord = (random: Random): string =>
  Array.from({ length: 9 }, () =>
    LETTERS.charAt(random.below(LETTERS.length))
  ).join("");

/** A file with a password of small letters in two parts, which a message may quote. */
export const secretMessageAt = (seed: number, index: number): FuzzInput => {
  const random = createRandom(seed, index);
  const isNamedElsewhere = random.chance(0.1);
  const kind = random.pick(["compose", "dockerfile"] as const);
  const file = random.pick(kind === "compose" ? COMPOSE_FILES : DOCKERFILES);
  const canaries = [createWord(random), createWord(random)];
  const [first = "", second = ""] = canaries;
  const password = random.pick(PASSWORDS)(first, second);

  if (isNamedElsewhere) {
    const [namedKind, text] = random.pick(NAMED_ELSEWHERE);

    return {
      canaries,
      content: `${text.replaceAll("·", () => password)}\n`,
      kind: namedKind,
    };
  }

  const setting = random.pick(SETTINGS).replace("·", () => password);

  return {
    canaries,
    content: `${file.replaceAll("~", () => setting)}\n`,
    kind,
  };
};
