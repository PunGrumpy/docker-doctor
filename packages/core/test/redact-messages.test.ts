import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { createRandom } from "./random";

const FAKE_VALUE = "Fk3v4lu3Zq9";

const messagesOf = (lines: readonly string[], rule: string): string[] =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", [])
    .filter((diagnostic) => diagnostic.rule === `docker-doctor/${rule}`)
    .map(({ message }) => message);

// Each `·` is where the password goes.
const COMMANDS = [
  "echo root:· | chpasswd",
  "echo me 'a b' | login --password-stdin; curl -u me:· https://x.test",
  "curl https://x.test/get?token=· -o out",
  "docker login -u me -p · registry.test",
  "login --password · --port 80",
  "login --password=· --port 80",
  "PGPASSWORD=· psql -h db",
  "npm config set _authToken ·",
  "echo password = · >> app.conf",
];

const SPELLINGS: readonly ((text: string) => string)[] = [
  (text) => text.replaceAll(/\W/gu, "\\$&"),
  (text) => `"${text.replaceAll(/["\\$`]/gu, "\\$&")}"`,
  (text) => `'${text.replaceAll("'", "")}'`,
  (text) => `"$A"'${text.replaceAll("'", "")}'`,
];

const ESCAPED_QUOTE = String.raw`'\''`;

const WRAPPERS: readonly ((command: string) => string)[] = [
  (command) => command,
  (command) => `${command} && echo "it's up"`,
  (command) => `echo 'a b' "c d" && ${command}`,
  (command) => `S="$(${command})" T='e f'`,
  (command) => `sh -c '${command.replaceAll("'", ESCAPED_QUOTE)}'`,
  (command) => `sh -c "${command.replaceAll(/["\\$`]/gu, "\\$&")}"`,
];

const CHARACTERS = `abcXYZ019;&|,=(){}<>*?#@!%^~+:/.' "\\$`.split("");

describe("a command that a message quotes", () => {
  test.each([1, 2, 3, 4])(
    "is masked as in the file or hidden, seed %d",
    (seed) => {
      const random = createRandom(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(random() * items.length)];

      for (let round = 0; round < 300; round += 1) {
        const letters = Array.from({ length: 8 }, () => pick(CHARACTERS));
        const password = pick(SPELLINGS)(`a${letters.join("")}`);
        const command = pick(COMMANDS).replace("·", () => password);

        const lines = [
          "FROM node:22",
          "COPY . .",
          `RUN ${pick(WRAPPERS)(command)} && npm install`,
        ];

        const frame = redactSecretLines(lines).at(-1)?.slice("RUN ".length);

        // The frame shows a password behind a variable, as in `echo root:"$A"'<value>'`.
        // It is for the person who has the file, and a message goes further.
        const shown = frame?.includes("$A") === true ? "***" : frame;

        expect({ lines, messages: messagesOf(lines, "order-layers") }).toEqual({
          lines,
          messages: [
            `Running package installation command '${shown}' after copying application files (at line 2). This invalidates the cache on any code changes.`,
          ],
        });
      }
    }
  );

  test.each([
    [`'root:${FAKE_VALUE}'`, "'root:***'"],
    [`root:'${FAKE_VALUE}'`, "root:***"],
    [`"root:it's ${FAKE_VALUE}"`, `"root:***"`],
  ])("is all that is masked with the account %s", (account, shown) => {
    const lines = [
      "FROM node:22 AS build",
      `RUN echo ${account} | chpasswd && npm install`,
      "FROM build",
      `RUN echo ${account} | chpasswd && npm install`,
      `ADD "it's here" 'a;token=${FAKE_VALUE}' "/app/a b/"`,
    ];

    const command = `echo ${shown} | chpasswd && npm install`;

    expect([
      ...messagesOf(lines, "avoid-dev-dependencies"),
      ...messagesOf(lines, "prefer-copy-over-add"),
    ]).toEqual([
      `Running package install '${command}' in stage 'build', whose layers the final stage inherits, without omitting devDependencies.`,
      `Running package install '${command}' in the final stage without omitting devDependencies.`,
      // No shell reads these words, so what follows can be the rest of the token.
      "ADD instruction used for regular files: '***'. COPY is simpler and less prone to magic side effects.",
    ]);
  });
});

// Each `·` is a quote that nothing closes, and the password stands at the end.
const OPEN_COMMANDS = [
  ["login --password ·", "login --password ***"],
  ["login --password=·", "login --password=***"],
  ["docker login -u me -p ·", "docker login -u me -p ***"],
  ["sshpass -p ·", "sshpass -p ***"],
  ["mysql -p·", "mysql -p***"],
  ["curl -u ·me:", "curl -u ***"],
  ["API_TOKEN=·", "API_TOKEN=***"],
  ["npm config set _authToken ·", "npm config set _authToken ***"],
  ["docker run -e ·API_TOKEN=", "docker run -e ·API_TOKEN=***"],
  ["echo ·password = ", "echo ·password = ***"],
];

describe("a string that a command never closes", () => {
  test.each(OPEN_COMMANDS)("hides the rest of %s", (command, shown) => {
    const random = createRandom(7);

    const characters = CHARACTERS.filter(
      (character) => !`"'\\$`.includes(character)
    );

    for (let round = 0; round < 100; round += 1) {
      const quote = round % 2 === 0 ? "'" : '"';

      const password = Array.from(
        { length: 12 },
        () => characters[Math.floor(random() * characters.length)]
      ).join("");

      const [written, masked] = [`${command}a${password}`, shown].map((text) =>
        `npm install && ${text}`.replace("·", quote)
      );

      const lines = ["FROM node:22", "COPY . .", `RUN ${written}`];

      expect([
        redactSecretLines(lines).at(-1),
        ...messagesOf(lines, "order-layers"),
      ]).toEqual([
        `RUN ${masked}`,
        `Running package installation command '${masked}' after copying application files (at line 2). This invalidates the cache on any code changes.`,
      ]);
    }
  });

  test.each([
    "RUN echo it's && login --password $PW && echo ordinary",
    `RUN echo it's && login --password "$PW" && echo ordinary`,
    "RUN echo 'x --password=",
  ])("hides nothing in %s", (line) => {
    expect(redactSecretLines([line])).toEqual([line]);
  });
});
