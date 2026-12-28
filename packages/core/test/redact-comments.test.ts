import { describe, expect, test } from "bun:test";

import { readDockerfileIgnores } from "../src/parsers/dockerfile-ignores";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { applyIgnores } from "../src/runners/apply-ignores";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { createRandom } from "./random";

const FILE = "Dockerfile";
const FAKE_VALUE = ["Fk3v4", "lu3Zq9"].join("");
const SIGNED_VALUE = ["sig=me", FAKE_VALUE].join(":");
const DIRECTIVE = "# docker-doctor-ignore no-root-user -- ";

// The comment in the code frame, and the reason that the report takes from it.
const shownFor = (comment: string): (string | null | undefined)[] => {
  const lines = ["FROM alpine:3.20", DIRECTIVE + comment, "USER root"];
  const content = lines.join("\n");
  const instructions = parseDockerfile(content);

  const { suppressed } = applyIgnores(
    runDockerfileRules(instructions, FILE, []),
    new Map([[FILE, readDockerfileIgnores(content, instructions)]])
  );

  return [
    redactSecretLines(lines).at(1),
    ...suppressed.map(({ reason }) => reason),
  ];
};

describe("a secret in a comment with an apostrophe", () => {
  test.each([
    "don't change 'https://h.test/x?<value>' because the vendor's API needs it",
    "it's 'https://h.test/x?<value>', don't ask",
    "the client's `curl -u <value> https://h.test` can't go",
  ])("is all that is masked in %s", (comment) => {
    const shown = comment.replace("<value>", "***");

    expect(shownFor(comment.replace("<value>", SIGNED_VALUE))).toEqual([
      DIRECTIVE + shown,
      shown,
    ]);
  });

  // A reason leaves the machine, and what follows can be the rest of the password.
  test.each([
    [
      `we don't pass --password ${SIGNED_VALUE} here, it's a test`,
      "we don't pass --password *** here, it's a test",
    ],
    [
      `we don't pass --password '${FAKE_VALUE} x' here`,
      "we don't pass --password *** here",
    ],
    [`RUN login --token=me''two${FAKE_VALUE}' go`, "RUN login --token=*** go"],
    [
      `DB_PASSWORD='two ${FAKE_VALUE}'s value is old`,
      "DB_PASSWORD=*** value is old",
    ],
    [
      `RUN login --password pass's ${FAKE_VALUE}' go`,
      "RUN login --password *** go",
    ],
  ])("hides the whole reason behind a name in %s", (comment, shown) => {
    expect(shownFor(comment)).toEqual([DIRECTIVE + shown, "***"]);
  });

  test.each([
    [
      `RUN curl -u me:"${FAKE_VALUE} x" https://h.test && echo 'a b'`,
      "RUN curl -u *** https://h.test && echo 'a b'",
    ],
    [
      `RUN curl -u'me:${FAKE_VALUE} x' https://h.test`,
      "RUN curl -u*** https://h.test",
    ],
    [`RUN mysql -p's ${FAKE_VALUE}' db`, "RUN mysql -p*** db"],
    [`RUN mysql -p'two ${FAKE_VALUE}'s db`, "RUN mysql -p*** db"],
  ])("is masked up to its last quote in %s", (comment, shown) => {
    expect(shownFor(comment)).toEqual([DIRECTIVE + shown, shown]);
  });
});

// Each `·` is where the password goes, right behind a letter in most of them.
const COMMANDS = [
  "curl -u· https://h.test",
  "mysql -p· db",
  "login --token=x· go",
  "login --password · go",
  "echo -n· | chpasswd",
  "npm set _authToken=·",
];

const SPELLINGS: readonly ((text: string) => string)[] = [
  (text) => `'${text}'`,
  (text) => `"${text}"`,
  (text) => `pass'${text}'`,
  (text) => `'${text}'s`,
];

const PIECES = [
  "s",
  "t",
  "ll",
  "re",
  "a",
  "me:",
  "root:",
  " ",
  " ",
  ",",
  "-",
  "_",
];

test.each([1, 2, 3])(
  "a command that is commented out is masked as in a RUN, seed %d",
  (seed) => {
    const random = createRandom(seed);

    const pick = <Item>(items: readonly Item[]): Item =>
      items[Math.floor(random() * items.length)];

    for (let round = 0; round < 500; round += 1) {
      const text = Array.from({ length: 6 }, () => pick(PIECES)).join("");
      const command = pick(COMMANDS).replace("·", pick(SPELLINGS)(text));
      const [commented] = redactSecretLines([`# ${command}`]);
      const [run] = redactSecretLines([`RUN ${command}`]);

      expect({ command, shown: commented.slice("# ".length) }).toEqual({
        command,
        shown: run.slice("RUN ".length),
      });
    }
  }
);
