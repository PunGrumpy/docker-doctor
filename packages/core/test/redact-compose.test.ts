import { describe, expect, test } from "bun:test";

import { parseCompose } from "../src/parsers/compose-parser";
import { redactComposeLines } from "../src/rules/redact-compose";
import { runComposeRules } from "../src/runners/compose-runner";
import { cpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

const redact = (text: string): string =>
  redactComposeLines(text.split("\n")).join("\n");

const LETTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LETTERS_AND_DIGITS = `${LETTERS}0123456789`;
const ANY_CHARACTER = `${LETTERS_AND_DIGITS};&|,=(){}<>*?#@!%^~+:/.'"\\$`;

// The text with each letter and digit changed to another one.
const rotate = (text: string): string =>
  text.replaceAll(/[a-z0-9]/giu, (character) =>
    LETTERS_AND_DIGITS.charAt(
      (LETTERS_AND_DIGITS.indexOf(character) + 13) % LETTERS_AND_DIGITS.length
    )
  );

const inUnicode = (text: string): string =>
  text.replaceAll(
    /./gu,
    (character) =>
      `\\u${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`
  );

const inDoubleQuotes = (text: string): string =>
  text.replaceAll(/["\\]/gu, (character) => `\\${character}`);

const inSingleQuotes = (text: string): string => text.replaceAll("'", "''");

// The ways to write a value of several words as one YAML scalar, with `gap`
// as a line break and the indentation after it.
type Spelling = (words: readonly string[], gap: string) => string;

const fold = (words: readonly string[], end: string, gap: string): string =>
  words.join(`${end}${gap}`);

const FLOW_SPELLINGS: readonly Spelling[] = [
  (words) => `"${inDoubleQuotes(words.join(" "))}"`,
  (words) => `'${inSingleQuotes(words.join(" "))}'`,
  (words) => `"${inUnicode(words.join(" "))}"`,
  (words) => `!!str "${inDoubleQuotes(words.join(" "))}"`,
  (words, gap) => `"${words.map(inDoubleQuotes).join(gap)}"`,
  (words, gap) => `'${fold(words.map(inSingleQuotes), "\n", gap)}'`,
  (words, gap) => `"${fold(words.map(inDoubleQuotes), " \\", gap)}\\${gap}"`,
  (words, gap) => `${gap}"${inDoubleQuotes(words.join(" "))}"`,
];

const BLOCK_SPELLINGS: readonly Spelling[] = [
  ...FLOW_SPELLINGS,
  (words, gap) => `|${gap}${words.join(" ")}`,
  (words, gap) => `|- # note${gap}${words.join(gap)}`,
  (words, gap) => `>-${gap}${words.join(gap)}`,
  (words, gap) => `!!str >+${gap}${fold(words, "\n", gap)}\n`,
];

const FLOW_KEYS = ["DB_PASSWORD", '"DB_PASSWORD"', "'DB_PASSWORD'"];

const BLOCK_KEYS = [
  ...FLOW_KEYS,
  "DB_PASSWORD ",
  '"\\u0044B_PASSWORD"',
  "? DB_PASSWORD\n      ",
  '? "DB_PASS\\\n         WORD"\n      ',
];

interface Entry {
  key: string;
  name: string;
  // The value as one scalar, after `prefix`.
  write: (key: string, value: (prefix?: string) => string) => string;
}

// The ways to give a service that value under a secret key.
const BLOCK_ENTRIES: readonly Omit<Entry, "key">[] = [
  {
    name: "a block list",
    write: (_key, value) =>
      `    environment:\n      - ${value("DB_PASSWORD=")}`,
  },
  {
    name: "a block mapping",
    write: (key, value) => `    environment:\n      ${key}: ${value()}`,
  },
  {
    name: "a build argument",
    write: (key, value) => `    build:\n     args:\n      ${key}: ${value()}`,
  },
  {
    name: "a value behind an alias",
    write: (key, value) =>
      `    labels:\n      first: &shared ${value()}\n    environment:\n      ${key}: *shared`,
  },
];

const FLOW_ENTRIES: readonly Omit<Entry, "key">[] = [
  {
    name: "a flow list",
    write: (_key, value) =>
      `    environment: [A=b, ${value("DB_PASSWORD=")}, C=d]`,
  },
  {
    name: "a flow mapping",
    write: (key, value) => `    environment: {A: b, ${key}: ${value()}, C: d}`,
  },
  {
    name: "a flow mapping over lines",
    write: (key, value) =>
      `    environment: {\n      ${key}: ${value()},\n      C: d\n    }`,
  },
];

const isReported = (text: string): boolean =>
  runComposeRules(parseCompose(text, "compose.yml"), "compose.yml").some(
    ({ rule }) => rule === "docker-doctor/no-plaintext-secrets"
  );

// Compose puts the value of a variable here, and the rule does not know it.
const VARIABLE_RE = /\$[A-Za-z_{]/u;

const generateWord = (roll: () => number, characters: string): string => {
  const pick = (from: string) => from.charAt(Math.floor(roll() * from.length));

  // A letter at each end keeps YAML from reading the word as syntax.
  return [
    pick(LETTERS),
    ...Array.from({ length: 6 }, () => pick(characters)),
    pick(LETTERS),
  ].join("");
};

describe("a secret in a Compose file, in any YAML spelling", () => {
  // Two files that differ only in the secret have the same masked text.
  test.each([
    ...BLOCK_ENTRIES.map((entry) => ({
      ...entry,
      keys: BLOCK_KEYS,
      spellings: BLOCK_SPELLINGS,
    })),
    ...FLOW_ENTRIES.map((entry) => ({
      ...entry,
      keys: FLOW_KEYS,
      spellings: FLOW_SPELLINGS,
    })),
  ])("never shows in $name", ({ keys, spellings, write }) => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const roll = createRandom(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(roll() * items.length)];

      const characters = pick([LETTERS_AND_DIGITS, ANY_CHARACTER]);
      const key = pick(keys);
      const spell = pick(spellings);

      const words = Array.from({ length: 1 + Math.floor(roll() * 3) }, () =>
        generateWord(roll, characters)
      );

      const inService = ([first, ...rest]: readonly string[]): string => {
        const entry = write(key, (prefix = "") =>
          spell([prefix + first, ...rest], "\n          ")
        );

        return `services:\n  web:\n    image: nginx:1.27.3\n${entry}\n    init: true\n`;
      };

      const text = inService(words);
      const shown = redact(text);

      const reported = isReported(text) || VARIABLE_RE.test(words.join(" "));

      expect({ reported, seed, shown, text }).toEqual({
        reported: true,
        seed,
        shown: redact(inService(words.map(rotate))),
        text,
      });
      expect(shown.split("\n")).toHaveLength(text.split("\n").length);
      expect(shown).toContain("\n    image: nginx:1.27.3\n");
      expect(shown).toContain("\n    init: true\n");
    }
  });
});

const SECRET = "fakevalue1fakevalue1";
const NUMBER = "918273645546372819";

const inCompose = (lines: readonly string[]): string[] =>
  redactComposeLines(["services:", "  web:", ...lines]).slice(2);

describe("redactComposeLines", () => {
  // Each `·` is where the secret goes.
  test.each([
    ["is the next item", SECRET, ["- --requirepass", "- ·"]],
    ["is a number", NUMBER, ["- --requirepass", "- ·"]],
    ["is in quotes", `${SECRET} a;b`, ["- '--requirepass'", '- "·"']],
    ["is in a script", SECRET, ["- |", "  true", "  redis-cli -a · ping"]],
    ["is on a continued line", SECRET, ["- |", "  redis-cli \\", "    -a ·"]],
  ])("masks a password in a command list that %s", (_name, secret, items) => {
    const linesWith = (value: string): string[] =>
      ["    command:", ...items.map((item) => `      ${item}`)].map((line) =>
        line.replace("·", value)
      );

    expect(inCompose(linesWith(secret))).toEqual(linesWith("***"));
  });

  test("masks a password that shares an item with its flag", () => {
    const [, item] = inCompose([
      "    command:",
      `      - "--requirepass ${SECRET}"`,
    ]);

    expect(item).toStartWith('      - "--requirepass ***');
    expect(item).not.toContain(SECRET);
  });

  test("masks each line of a password in a command list", () => {
    expect(
      inCompose([
        "    command:",
        "      - --requirepass",
        `      - ${SECRET}`,
        "        a",
      ])
    ).toEqual([
      "    command:",
      "      - --requirepass",
      "      - ***",
      "        ***",
    ]);
  });

  test("masks a value as the secrets rule reads it", () => {
    expect(
      inCompose([
        "    environment:",
        `      - "API_KEY=https://example.com ${SECRET}"`,
        "      - A=b",
        `    build: { args: { API_KEY: " $${SECRET}" } }`,
        `    command: [curl, "-ume:two ${SECRET}", https://example.com]`,
      ])
    ).toEqual([
      "    environment:",
      '      - "API_KEY=***',
      "      - A=b",
      '    build: { args: { API_KEY: " ***" } }',
      '    command: [curl, "-u***", https://example.com]',
    ]);
  });

  // Each `·` is where the secret goes.
  test.each([
    ["the password", "&a ·", "[redis-server, --requirepass, *a, --port, '1']"],
    ["the flag", '&a "--requirepass"', "[redis-server, *a, ·, --port, '1']"],
    ["the command", "&a redis-cli", "[*a, -a, ·, ping]"],
    ["a script", '&a "redis-cli -a · ping"', "[sh, -c, *a]"],
    ["a password named like a flag", "&-a ·", "[redis-cli, -a, *-a, ping]"],
    ["a password named like a switch", "&1 ·", "[redis-cli, -a, *1, ping]"],
  ])("masks a password in a command where an alias is %s", (...row) => {
    const [, anchored, command] = row;

    const linesWith = (value: string): string[] =>
      [`    labels: { a: ${anchored} }`, `    command: ${command}`].map(
        (line) => line.replace("·", value)
      );

    expect(inCompose(linesWith(SECRET))).toEqual(linesWith("***"));
  });

  test("masks the user name and password an alias gives curl", () => {
    expect(
      inCompose([
        `    labels: { a: &user "me:${SECRET}", b: &id 1000:1000 }`,
        "    command: [curl, -u, *user, https://x.test]",
        "    entrypoint: [run, -u, *id]",
      ])
    ).toEqual([
      '    labels: { a: &user "***", b: &id 1000:1000 }',
      "    command: [curl, -u, *user, https://x.test]",
      "    entrypoint: [run, -u, *id]",
    ]);
  });

  test("masks a list with an alias whole when aliases repeat too much", () => {
    const shown = redactComposeLines([
      `x-text: &text ${"b".repeat(100_000)}`,
      "x-flag: &flag --password",
      "x-lists:",
      ...Array.from({ length: 11 }, () => "  - [echo, *text]"),
      `  - [login, *flag, ${SECRET}]`,
      "  - [echo, hello]",
    ]);

    expect(shown.slice(-2)).toEqual([
      "  - [***, *flag, ***]",
      "  - [echo, hello]",
    ]);
  });

  test("keeps the rest of a quoted command around the secret", () => {
    expect(
      inCompose([
        `    command: "sh -c \\"redis-server --requirepass ${SECRET} -v\\""`,
        `    entrypoint: 'sh -c ''redis-server --requirepass ${SECRET} -v'''`,
      ])
    ).toEqual([
      '    command: "sh -c \\"redis-server --requirepass *** -v\\""',
      "    entrypoint: 'sh -c ''redis-server --requirepass *** -v'''",
    ]);
  });

  test.each([
    [
      String.raw`"echo \x20a && curl https://x.test/a?v=1 && run --port 80"`,
      String.raw`"echo \x20a && curl https://x.test/a?*** && run --port 80"`,
    ],
    [
      String.raw`"\U0001F600\_\N\L\e\/\"\\ login --token \x66ake\u0031 me"`,
      String.raw`"\U0001F600\_\N\L\e\/\"\\ login --token *** me"`,
    ],
    ['"\u{1F600} login --token fake1 me"', '"\u{1F600} login --token *** me"'],
    [
      "'\u{1F600}'' login --token fake1 me'",
      "'\u{1F600}'' login --token *** me'",
    ],
    ["\u{1F600} login --token fake1 me", "\u{1F600} login --token *** me"],
  ])("keeps the escapes and the rest of %s", (command, masked) => {
    expect(inCompose([`    command: ${command}`])).toEqual([
      `    command: ${masked}`,
    ]);
  });

  // yaml reads the two halves as one character. Compose refuses the file.
  test("masks a whole value that spells one character with two escapes", () => {
    expect(
      inCompose([String.raw`    command: "\ud83d\ude00 login --token fake1"`])
    ).toEqual(['    command: "***"']);
  });

  test("masks a secret in a comment and after a byte order mark", () => {
    expect(
      redactComposeLines([
        `\uFEFF{"environment": {"DB_PASSWORD": "${SECRET}"}}`,
        `# DB_PASSWORD: ${SECRET}`,
      ])
    ).toEqual([
      `\uFEFF{"environment": {"DB_PASSWORD": "***"}}`,
      "# DB_PASSWORD: ***",
    ]);
  });

  test("leaves a file without a literal secret as written", () => {
    const lines = [
      "x-env: &env",
      `  "DB_PASSWORD": "\${DB_PASSWORD}"`,
      "  DB_PASSWORD_FILE: /run/secrets/db",
      "services:",
      "  web:",
      "    image: 'nginx:1.27.3'",
      "    environment: { <<: *env, AUTH_ENABLED: true, LOG_LEVEL: debug }",
      "    command: [redis-server, --port, '6379', --requirepass, $PASSWORD]",
      "    configs: [{ source: a, target: /b }]",
      "    healthcheck:",
      "      test: >-",
      "        curl -f http://localhost/",
      "        || exit 1",
      "  db:",
      "    environment:",
      `      - DB_PASSWORD="\${DB_PASSWORD}"`,
      "      - API_KEY=''",
      "    command: [mysql, --password, '', app]",
      `    entrypoint: [sh, -c, 'TOKEN="$(cat /run/token)" app --port 80']`,
      "    healthcheck:",
      `      test: [CMD-SHELL, 'mysqladmin ping --password="$PW" || exit 1']`,
      "  job:",
      "    entrypoint: [sh, -c]",
      `    command: ["MYSQL_ALLOW_EMPTY_PASSWORD=yes exec mysqld --port 3307"]`,
      `    labels: ["run=export AUTH=true; exec app --port 80"]`,
    ];

    expect(redactComposeLines(lines)).toEqual(lines);
  });
});

const COUNT = 5000;

const repeat = (unit: string): string => unit.repeat(COUNT);

const LONG_ALIASED = `a: &a ${repeat("b")}\n`;

const NESTED = `a: ${repeat("[")}${repeat("]")}`;

describe("the masking of a long Compose file", () => {
  test.each([
    ["one long list", `a:\n${repeat("  - TOKEN=b1b1b1\n")}`],
    ["one long flow list", `a: [${repeat("--password, b, ")}]`],
    ["many secrets in one value", `a: "${repeat("TOKEN=b1 ")}"`],
    ["many secrets in one escaped value", `a: "\\x41${repeat("TOKEN=b1 ")}"`],
    ["many user flags in one value", `a: "${repeat("-u=a:b=-u=a:b=")}"`],
    [
      "a value under many keys",
      `${LONG_ALIASED}c:\n${repeat("- TOKEN: *a\n")}`,
    ],
    ["a value in many lists", `${LONG_ALIASED}c:\n${repeat("- [-a, *a]\n")}`],
    ["a key of many values", `${LONG_ALIASED}c:\n${repeat("- *a : b\n")}`],
    ["a value with many blanks", `a: "b${repeat(" ")}\n${repeat(" ")}c"`],
    ["a list nested in lists", NESTED],
    ["many comments", repeat("# TOKEN: b1\n")],
    ["one long comment", `# ${repeat("TOKEN=b1: ")}`],
    ["a comment behind many secrets", repeat("- TOKEN=b1 # b1b1\n")],
    ["many entries cut at a colon", `a:\n${repeat("  - DSN=Pwd=b1b1;:\n")}`],
    ["many lines below secret keys", `a: |\n${repeat("  token:\n  - b1\n")}`],
    ["a list of settings that nest", `environment: ${NESTED.slice(3)}`],
  ])("reads %s in linear time", (_name, text) => {
    const milliseconds = cpuMilliseconds(() => {
      redact(text);
    });

    expect(milliseconds).toBeLessThan(3000);
  });

  test("masks a file nested too deep for yaml line by line", () => {
    const nested = NESTED.repeat(4);

    expect(redactComposeLines([`DB_PASSWORD: ${SECRET}`, nested])).toEqual([
      "DB_PASSWORD: ***",
      nested,
    ]);
  });
});
