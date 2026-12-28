import type { Random } from "./random";
import { createRandom } from "./random";
import type { FuzzInput, InputKind } from "./scan";
import { createCanary } from "./secrets";

/** A file that is right as it is, but for the odd way one line holds a secret. */
export interface SecretFile {
  input: FuzzInput;
  /** Names the way the line is written. */
  spelling: string;
}

type Named<Value> = readonly [name: string, value: Value];

type Write = (text: string) => string;

// Each `·` is where the secret goes.
const SETTINGS: readonly Named<string>[] = [
  ["token", "API_TOKEN=·"],
  ["words", "API_TOKEN=two ·"],
  ["words-behind", "DB_PASSWORD=· two"],
  ["words-with-colon", "DB_PASSWORD=a: ·"],
  ["empty-and-word", "API_TOKEN=: ·"],
  ["list-behind-colon", "API_TOKEN=a: [·]"],
  ["pair", "DSN=Pwd=·;"],
  ["pair-with-words", "DSN=Pwd=two ·;Server=db"],
  ["pair-with-colon", "DSN=Pwd=a: ·;Server=db"],
  ["later-pair", "DSN=Server=db;Password=two ·;Database=app"],
  ["key-pair", "STORE=AccountName=app;AccountKey=·;"],
  ["url", "DATABASE_URL=postgres://app:·@db/app"],
  ["url-with-words", "DATABASE_URL=postgres://app:two ·@db/app"],
  ["go-address", "DSN=app:·@tcp(db:3306)/app"],
];

const ENDS: readonly Named<string>[] = [
  ["plain", ""],
  ["colon", ":"],
  ["colon-and-value", ": x"],
  ["blank-and-colon", " : x"],
  // The rule reports this one, and its message names the key.
  ["colon-and-url", ": postgres://app:·@db/app"],
];

const inUnicode: Write = (text) =>
  text.replaceAll(/[a-z]/gu, (letter) =>
    letter === "t" ? String.raw`\x74` : letter
  );

const QUOTINGS: readonly Named<Write>[] = [
  ["bare", (text) => text],
  ["single-quoted", (text) => `'${text}'`],
  ["double-quoted", (text) => `"${text}"`],
  ["escaped", (text) => `"${inUnicode(text)}"`],
  ["tagged", (text) => `!!str ${text}`],
  ["anchored", (text) => `&s ${text}`],
];

const inService: Write = (block) =>
  `services:\n  app:\n    image: app\n${block}\n    privileged: true\n`;

const HOLDERS: readonly Named<string>[] = [
  ["environment", "    environment:"],
  ["args", "    build:\n      args:"],
  ["labels", "    labels:"],
  ["annotations", "    annotations:"],
];

const LAYOUTS: readonly Named<Write>[] = [
  ["list", (item) => `\n        - ${item}`],
  ["list-tab", (item) => `\n        -\t${item}`],
  ["list-of-lists", (item) => `\n        - - ${item}`],
  ["key", (item) => `\n        ${item}`],
  ["key-in-question", (item) => `\n        ? ${item}`],
  ["item-in-question", (item) => `\n        - ? ${item}`],
  ["comment", (item) => `\n        - A=b # ${item}`],
  ["commented-out", (item) => `\n        - A=b\n        # - ${item}`],
  ["commented-out-tight", (item) => `\n        - A=b\n        #- ${item}`],
  ["next-line", (item) => `\n        -\n          ${item}`],
];

const BLOCKS: readonly Named<Write>[] = [
  ["literal", (text) => `\n        - |\n          ${text}`],
  [
    "folded",
    (text) => `\n        - >-\n          ${text.replace(" ", "\n          ")}`,
  ],
  ["split", (text) => `\n        - ${text.replace(" ", "\n          ")}`],
  [
    "split-quoted",
    (text) => `\n        - "${text.replace(" ", "\n          ")}"`,
  ],
];

const FLOWS: readonly Named<Write>[] = [
  ["flow-list", (item) => ` [A=b, ${item}]`],
  ["flow-key", (item) => ` {A: b, ${item}}`],
  ["flow-set", (item) => ` !!set {${item}}`],
];

// A key with the secret as its value, below it or beside it.
const VALUES: readonly Named<string>[] = [
  ["value", "API_TOKEN: ·"],
  ["quoted-key", '"API_TOKEN": ·'],
  ["blank-behind-key", "API_TOKEN : two ·"],
  ["key-in-question", "? API_TOKEN\n        : ·"],
  ["list-below", "API_TOKEN:\n          - ·"],
  ["list-beside", "API_TOKEN:\n        - ·"],
  ["mapping-below", "API_TOKEN:\n          value: ·"],
  ["flow-below", "API_TOKEN: {a: [·]}"],
  ["key-below", "API_TOKEN: {·: a}"],
  ["next-line", "API_TOKEN:\n          ·"],
  ["literal", "API_TOKEN: |\n          two\n          ·"],
  ["twice", "API_TOKEN: x\n        API_TOKEN: ·"],
  ["pair-with-words", "DSN: Pwd=two ·;Server=db"],
  ["pair", 'DSN: "Server=db;Pwd=two ·;"'],
  ["comment", `API_TOKEN: \${API_TOKEN} # was ·`],
  ["comment-twice", "API_TOKEN: · # not ·"],
  ["comment-above", "# ·\n        API_TOKEN: ·"],
  ["comment-below", "API_TOKEN: two ·\n        # change ·."],
  ["commented-out", "# API_TOKEN: two ·"],
  ["commented-out-tight", "#API_TOKEN: ·"],
];

const ARGUMENTS: readonly Named<readonly string[]>[] = [
  ["flag", ["app", "--password=·"]],
  ["flag-with-words", ["app", "--password=two ·"]],
  ["flag-and-value", ["app", "--password", "·"]],
  ["flag-and-words", ["app", "--api-key", "two ·"]],
  ["user", ["curl", "-u", "me:·"]],
  ["user-with-blank", ["curl", "-u", "me: ·"]],
  ["short-flag", ["redis-cli", "-a", "·"]],
  ["pair", ["app", "--dsn=Server=db;Pwd=two ·;"]],
];

const COMMANDS: readonly Named<string>[] = [
  ["command", "    command:"],
  ["entrypoint", "    entrypoint:"],
  ["healthcheck", "    healthcheck:\n      test:"],
];

const DOCUMENTS: readonly Named<string>[] = [
  ["secret-content", "secrets:\n  db:\n    content: ·"],
  ["secret-block", "secrets:\n  db:\n    content: |\n      two\n      ·"],
  ["secret-environment", "secrets:\n  db:\n    environment: ·"],
  ["config-pair", "configs:\n  a:\n    content: |\n      password=·"],
  [
    "config-json",
    'configs:\n  a:\n    content: |\n      {"password":\n       "·"}',
  ],
  [
    "config-list",
    "configs:\n  a:\n    content: |\n      passwords: 1\n      password:\n      - ·",
  ],
  ["alias", "x-e: &e\n  - DSN=Pwd=·;:\nx-s:\n  environment: *e"],
  ["alias-of-item", "x-e: &e API_TOKEN=two ·\nx-s:\n  environment:\n    - *e"],
  ["alias-of-key", "x-e: &e API_TOKEN\nx-s:\n  environment:\n    *e : ·"],
  ["merge", "x-e: &e\n  API_TOKEN: two ·\nx-s:\n  environment:\n    <<: *e"],
];

const DOCKERFILE_LINES: readonly Named<string>[] = [
  ["env", "ENV API_TOKEN=·"],
  ["env-words", "ENV API_TOKEN=two ·"],
  ["env-words-behind", "ENV API_TOKEN=· two"],
  ["env-blank", "ENV API_TOKEN= ·"],
  ["env-colon", "ENV API_TOKEN: ·"],
  ["env-later-colon", "ENV A=1 API_TOKEN: ·"],
  ["env-legacy", "ENV API_TOKEN two ·"],
  ["env-pair", "ENV DSN=Pwd=·;:"],
  ["env-pair-words", "ENV DSN=Server=db;Pwd=two ·;"],
  ["env-pair-quoted", 'ENV DSN="Pwd=two ·;Server=db"'],
  ["env-pair-legacy", "ENV DSN Server=db;Pwd=two ·;"],
  ["env-url-words", 'ENV U="postgres://app:two ·@db/app"'],
  ["env-break", "ENV API_TOKEN=\\\n  ·"],
  ["env-break-comment", "ENV API_TOKEN=\\\n# not ·\n  ·"],
  ["arg-words", "ARG API_TOKEN=two ·"],
  ["arg-blank", "ARG API_TOKEN = ·"],
  ["arg-colon", "ARG API_TOKEN: ·"],
  ["label-words", 'LABEL api.token="two ·"'],
  ["label-pair", "LABEL a=Pwd=·;:"],
  ["onbuild", "ONBUILD ENV DSN=Server=db;Pwd=two ·;"],
  ["run", "RUN API_TOKEN='two ·' make"],
  ["run-pair", "RUN DSN='Server=db;Pwd=two ·;' make"],
  ["run-export", 'RUN export DSN="Pwd=two ·;" && make'],
  ["run-pair-bare", String.raw`RUN DSN=Pwd=·\;: make`],
  ["run-flag-colon", "RUN app --password: ·"],
  ["run-go-address", 'RUN DSN="app:·@tcp(db:3306)/app" make'],
  ["run-joined-env", "RUN \\\nENV API_TOKEN two ·"],
  ["run-joined-label", 'RUN a \\\nLABEL api.token="two ·"'],
  ["cmd-pair", 'CMD ["app", "--dsn=Server=db;Pwd=two ·;"]'],
  ["heredoc-pair", 'RUN <<EOF\nexport DSN="Server=db;Pwd=two ·;"\nEOF'],
  ["heredoc-list", "COPY <<EOF /a\npassword:\n  - ·\nEOF"],
  ["heredoc-list-beside", "COPY <<EOF /a\npassword:\n- ·\nEOF"],
  ["heredoc-next-line", "COPY <<EOF /a\npassword:\n  ·\nEOF"],
  ["heredoc-json", 'COPY <<EOF /a\n{"password":\n"·"}\nEOF'],
  ["heredoc-pair-line", "COPY <<EOF /a\ndsn: Server=db;Pwd=two ·;\nEOF"],
  ["heredoc-item", "COPY <<EOF /a\n- DSN=Pwd=·;:\nEOF"],
  ["comment-env", "# ENV API_TOKEN two ·"],
  ["comment-tight", "#ENV API_TOKEN=two ·"],
  ["comment-setting", "## API_TOKEN: two ·"],
  ["comment-item", "# - API_TOKEN=two ·"],
  ["comment-pair", "# DSN=Server=db;Pwd=two ·;"],
  ["ignore-setting", "# docker-doctor-ignore {API_TOKEN: two ·, A: b}"],
  ["ignore-reason", "# docker-doctor-ignore no-root-user -- API_TOKEN: two ·"],
  ["comment-repeats", "# not ·.\nENV API_TOKEN=·"],
];

const FILES: readonly Named<Write>[] = [
  ["", (text) => text],
  ["", (text) => text],
  ["crlf", (text) => text.replaceAll("\n", "\r\n")],
  ["bom", (text) => `\uFEFF${text}`],
  ["no-end", (text) => text.trimEnd()],
  ["blanks-at-end", (text) => text.replaceAll("\n", " \n")],
];

const settingText = (random: Random): Named<string> => {
  const [setting, text] = random.pick(SETTINGS);
  const [end, tail] = random.pick(ENDS);
  const [quoting, quote] = random.pick(QUOTINGS);
  const isInQuotes = random.chance(0.5);

  return [
    `${setting}.${end}.${quoting}`,
    isInQuotes ? quote(text + tail) : quote(text) + tail,
  ];
};

const COMPOSE_PLACES: readonly ((random: Random) => Named<string>)[] = [
  (random) => {
    const [name, item] = settingText(random);
    const [holder, key] = random.pick(HOLDERS);
    const [layout, write] = random.pick([...LAYOUTS, ...FLOWS]);

    return [`${holder}.${layout}.${name}`, inService(key + write(item))];
  },
  (random) => {
    const [name, text] = random.pick(SETTINGS);
    const [holder, key] = random.pick(HOLDERS);
    const [layout, write] = random.pick(BLOCKS);

    return [`${holder}.${layout}.${name}`, inService(key + write(text))];
  },
  (random) => {
    const [name, pair] = random.pick(VALUES);
    const [holder, key] = random.pick(HOLDERS);

    return [`${holder}.${name}`, inService(`${key}\n        ${pair}`)];
  },
  (random) => {
    const [name, words] = random.pick(ARGUMENTS);
    const [command, key] = random.pick(COMMANDS);
    const [end, tail] = random.pick(ENDS);
    const items = words.map((word) => `\n        - ${word}`).join("");

    return [`${command}.${name}.${end}`, inService(key + items + tail)];
  },
  (random) => {
    const [name, text] = random.pick(DOCUMENTS);

    return [name, `${text}\nservices:\n  app:\n    privileged: true\n`];
  },
];

const writeDockerfile = (random: Random): Named<string> => {
  const [name, lines] = random.pick(DOCKERFILE_LINES);

  return [name, `FROM debian\n${lines}\nUSER root\nRUN cd /x\n`];
};

const KINDS: readonly InputKind[] = ["compose", "compose", "dockerfile"];

/** The file that an index of a run stands for. */
export const secretFileAt = (seed: number, index: number): SecretFile => {
  const random = createRandom(seed, index);
  const kind = random.pick(KINDS);

  const [name, template] =
    kind === "compose"
      ? random.pick(COMPOSE_PLACES)(random)
      : writeDockerfile(random);

  const [file, write] = random.pick(FILES);
  const canary = createCanary(random);

  return {
    input: {
      canaries: [canary],
      content: write(template.replaceAll("·", canary)),
      kind,
    },
    spelling: [name, file].filter((part) => part !== "").join("."),
  };
};
