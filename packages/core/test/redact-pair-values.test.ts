import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { cpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

// BuildKit ends a word of an ENV, ARG or LABEL only at a blank that no quote
// and no escape character covers.
describe("the code frame masks a whole ENV, ARG or LABEL value", () => {
  test.each([
    ["ENV DB_PASSWORD=fake&value1", "ENV DB_PASSWORD=***"],
    ["ENV DB_PASSWORD=fake;value1 A=b", "ENV DB_PASSWORD=*** A=b"],
    ["ARG DB_PASSWORD=fake|value1", "ARG DB_PASSWORD=***"],
    [String.raw`ENV DB_PASSWORD=fake\ value1`, "ENV DB_PASSWORD=***"],
    [String.raw`ENV DB_PASSWORD="fake\" value1"`, "ENV DB_PASSWORD=***"],
    ['ENV DB_PASSWORD="fake value"1 A=b', "ENV DB_PASSWORD=*** A=b"],
    ['ENV DB_PASSWORD=fake" value1" A=b', "ENV DB_PASSWORD=*** A=b"],
    [`ENV DB_PASSWORD='fake value'"1 2" A=b`, "ENV DB_PASSWORD=*** A=b"],
    ['ENV "DB_PASSWORD"=fakevalue1', 'ENV "DB_PASSWORD"=***'],
    ['ENV DB_"PASS"WORD=fakevalue1', 'ENV DB_"PASS"WORD=***'],
    ['ENV A="b c"DB_PASSWORD=fake&value1', 'ENV A="b c"DB_PASSWORD=***'],
    ["ENV OPTS host=db password=fake&value1", "ENV OPTS host=db password=***"],
    ["ENV OPTS=-Dpassword=fake&value1", "ENV OPTS=-Dpassword=***"],
    ["ONBUILD ENV DB_PASSWORD=fake&value1", "ONBUILD ENV DB_PASSWORD=***"],
    ["LABEL api_key=fake&value1", "LABEL api_key=***"],
  ])("%s", (line, masked) => {
    expect(redactSecretLines([line])).toEqual([masked]);
  });
});

// A Dockerfile for Windows sets a backtick, because a path there holds
// backslashes. `C:\dir\"` ends a value then. In any other file a backtick is
// text.
describe("the code frame reads quotes with the escape character of the file", () => {
  test.each([
    ["`", String.raw`ENV A="b\"`, '"fake value1"'],
    ["`", "ENV A=b", "fake` value1"],
    ["`", "ENV A=b", '"fake`" value1"'],
    ["`", "ENV A=b", String.raw`"C:\fake\"`],
    ["`", "ARG", String.raw`C:\fake\ `.trimEnd()],
    ["\\", "ENV A=b", '"fake`"'],
    ["\\", "ARG", "fake`"],
  ])("%s in %s DB_PASSWORD=%s", (escapeCharacter, start, value) => {
    const directive = `# escape=${escapeCharacter}`;

    expect(
      redactSecretLines([directive, `${start} DB_PASSWORD=${value} C="d e"`])
    ).toEqual([directive, `${start} DB_PASSWORD=*** C="d e"`]);
  });
});

describe("redactSecrets on a value inside another", () => {
  test.each([
    [
      "mount -t cifs -o username=me,password=fakevalue1 //nas/a /mnt",
      "mount -t cifs -o username=me,password=*** //nas/a /mnt",
    ],
    [
      'ENV OPTS="username=me,password=fakevalue1" A=b',
      'ENV OPTS="username=me,password=***" A=b',
    ],
    [
      "ENV CONNECTION='Server=db;Password=fakevalue1;Port=1433'",
      "ENV CONNECTION='Server=db;Password=***;Port=1433'",
    ],
    [
      'docker run -e OPTS="a=1&token=fakevalue1" app',
      'docker run -e OPTS="a=1&token=***" app',
    ],
    ["ENV JAVA_OPTS=-Dpassword=fakevalue1", "ENV JAVA_OPTS=-Dpassword=***"],
    ["(API_KEY=fakevalue1 ./run)", "(API_KEY=*** ./run)"],
    [String.raw`API_KEY="fake\" value1" ./run`, "API_KEY=*** ./run"],
    [String.raw`API_KEY=fake\ value1 ./run`, "API_KEY=*** ./run"],
    ["login --password 'fake value1' me", "login --password *** me"],
    [String.raw`login --password fake\ value1 me`, "login --password *** me"],
  ])("masks %s", (text, masked) => {
    expect(redactSecrets(text)).toBe(masked);
  });

  test.each([
    `sh -c "API_KEY=$API_KEY ./run" && echo "a b"`,
    "mount -t nfs -o addr=nas,vers=4.2,ro :/a /mnt",
    "docker build --build-arg A=b --label c=d .",
  ])("leaves %s as written", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });

  test("masks a value inside a quoted command and keeps the closing quote", () => {
    expect(redactSecrets(`sh -c 'API_KEY="fake value1"' && echo "a b"`)).toBe(
      `sh -c 'API_KEY=***' && echo "a b"`
    );
  });
});

const VALUE_CHARACTERS = `abcXYZ019;&|,=(){}<>*?#@!%^~+:/.' "\\$\``.split("");

const escapeWith = (
  escapeCharacter: string,
  text: string,
  special: RegExp
): string =>
  text.replaceAll(special, (character) => `${escapeCharacter}${character}`);

// The ways to write one value as a single BuildKit word.
type Spelling = (value: string, escapeCharacter: string) => string;

const SPELLINGS: readonly Spelling[] = [
  (value, escapeCharacter) =>
    escapeWith(escapeCharacter, value, /[\s"'\\`$]/gu),
  (value, escapeCharacter) =>
    `"${escapeWith(escapeCharacter, value, /["\\`$]/gu)}"`,
  (value) => `'${value.replaceAll("'", "")}'`,
];

describe("an ENV value of any characters in any spelling", () => {
  test("is reported and never shows in the code frame", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const roll = createRandom(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(roll() * items.length)];

      const escapeCharacter = pick(["\\", "`"]);

      const word = Array.from({ length: 1 + Math.floor(roll() * 3) }, () => {
        const part = Array.from({ length: 6 }, () => pick(VALUE_CHARACTERS));

        return pick(SPELLINGS)(part.join(""), escapeCharacter);
      }).join("");

      const keyword = pick(["ENV", "ARG", "ENV A=b", "ENV A='b c'"]);
      const tail = pick(["", " C=d", ' C="d e"']);
      const directive = `# escape=${escapeCharacter}`;
      const line = `${keyword} DB_PASSWORD=x${word}${tail}`;

      const reported = runDockerfileRules(
        parseDockerfile(`${directive}\nFROM alpine:3.21\n${line}\n`),
        "Dockerfile",
        []
      ).some(({ rule }) => rule === "docker-doctor/no-secrets-in-env");

      const [, shown] = redactSecretLines([directive, line]);

      // BuildKit drops the blanks at the end of a line, so the mask leaves them.
      expect({ line, reported, seed, shown: shown.trimEnd() }).toEqual({
        line,
        reported: true,
        seed,
        shown: `${keyword} DB_PASSWORD=***${tail}`,
      });
    }
  });
});

// Outside quotes, a shell also gives a meaning to `;`, `(`, `*` and the like.
const SHELL_SPELLINGS: readonly Spelling[] = [
  (value, escapeCharacter) =>
    escapeWith(escapeCharacter, value, /[^\w,=:/.+@%^-]/gu),
  ...SPELLINGS.slice(1),
];

// What a shell reads as one value, with the place that it stands in.
const SHELL_PLACES = [
  ["RUN DB_PASSWORD=", " ./run"],
  ["RUN (DB_PASSWORD=", " ./run)"],
  ["RUN export A=b DB_PASSWORD=", " C=d"],
  ["RUN login --password=", " --port 80"],
  ["RUN login --password ", " --port 80"],
  ["RUN echo password = ", " >> login"],
  ["CMD login --password=", ""],
] as const;

describe("a shell value of any characters in any spelling", () => {
  test.each(SHELL_PLACES)("never shows in %s<value>%s", (before, after) => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const roll = createRandom(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(roll() * items.length)];

      const first = pick([",", ";", "&", "|", "=", ":", "#", "x"]);

      const rest = Array.from({ length: 6 }, () => pick(VALUE_CHARACTERS));
      const value = `${first}${rest.join("")}x`;
      const line = `${before}${pick(SHELL_SPELLINGS)(value, "\\")}${after}`;

      expect({ seed, shown: redactSecretLines([line]) }).toEqual({
        seed,
        shown: [`${before}***${after}`],
      });
    }
  });
});

describe("a password that opens with a comma", () => {
  test.each([
    ["RUN DB_PASSWORD=,ab1= ./x", "RUN DB_PASSWORD=*** ./x"],
    ["RUN DB_PASSWORD=,ab1=cd2 ./x", "RUN DB_PASSWORD=*** ./x"],
    ["RUN x --password=,ab1c==", "RUN x --password=***"],
    ['CMD ["x","--password=,ab1c=="]', 'CMD ["x","--password=***"]'],
    ['ENV A=b O="--password=,ab1c=="', 'ENV A=b O="--password=***"'],
  ])("is hidden in %s", (line, shown) => {
    expect(redactSecretLines([line])).toEqual([shown]);
  });
});

// An option such as `-o` takes a list of pairs with a comma between them.
describe("an empty password in a list of pairs", () => {
  test.each([
    "RUN mount -o user=me,api_key=,uid=1 //nas/a /mnt",
    "RUN mount -o user=me,api_key= //nas/a /mnt",
    'CMD ["mount","-o","user=me,api_key=,uid=1","//nas/a","/mnt"]',
  ])("hides nothing in %s", (line) => {
    expect(redactSecretLines([line])).toEqual([line]);
  });

  test.each([
    [
      "RUN mount -o user=me,token=,api_key=ab1cd2 //nas/a /mnt",
      "RUN mount -o user=me,token=,api_key=*** //nas/a /mnt",
    ],
    [
      'CMD ["mount","-o","user=me,token=,api_key=ab1cd2","//nas/a","/mnt"]',
      'CMD ["mount","-o","user=me,token=,api_key=***","//nas/a","/mnt"]',
    ],
  ])("leaves the next one hidden in %s", (line, shown) => {
    expect(redactSecretLines([line])).toEqual([shown]);
  });
});

// No rule reads a LABEL. BuildKit splits its words like those of an ENV.
test("a LABEL is masked like an ENV with the same words", () => {
  const roll = createRandom(1);

  const parts = [
    "api_key=",
    "note=",
    "password=",
    "ab1cd2",
    "ab1cd2",
    " ",
    '"',
    "'",
    ";",
    "&",
    "\\",
    "\\\n",
    "$X",
    "${X:-",
  ];

  let masked = 0;

  for (let round = 0; round < 2000; round += 1) {
    const words = Array.from(
      { length: 2 + Math.floor(roll() * 8) },
      () => parts[Math.floor(roll() * parts.length)]
    ).join("");

    const [label, env] = ["LABEL", "ENV"].map((keyword) =>
      redactSecretLines(`${keyword} ${words}`.split("\n"))
        .join("\n")
        .slice(keyword.length)
    );

    masked += Number(label.includes("***"));

    expect({ masked: label, words }).toEqual({ masked: env, words });
  }

  expect(masked).toBeGreaterThan(500);
});

describe("the assignment scan on one long word", () => {
  test.each(["a=", 'a="', "TOKEN=$_", 'TOKEN="$', "a,", "ENV a=`"])(
    "reads %j 40,000 times in linear time",
    (unit) => {
      const milliseconds = cpuMilliseconds(() => {
        redactSecrets(unit.repeat(40_000));
      });

      expect(milliseconds).toBeLessThan(1000);
    }
  );
});
