import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

// BuildKit ends a word of an ENV, ARG or LABEL only at a blank that no quote
// and no escape character covers. The mask ended the value at the first `;`,
// `&` or `|`, at an escaped blank and at a closing quote, so the code frame
// printed the rest of a value that `no-secrets-in-env` had just reported.
describe("the code frame masks a whole ENV, ARG or LABEL value", () => {
  test.each([
    ["ENV DB_PASSWORD=fake&value1", "ENV DB_PASSWORD=***"],
    ["ENV DB_PASSWORD=fake;value1 A=b", "ENV DB_PASSWORD=*** A=b"],
    ["ARG DB_PASSWORD=fake|value1", "ARG DB_PASSWORD=***"],
    [String.raw`ENV DB_PASSWORD=fake\ value1`, "ENV DB_PASSWORD=***"],
    ["ENV DB_PASSWORD=fake` value1", "ENV DB_PASSWORD=***"],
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
    ["ENV\tDB_PASSWORD\tfake&value1", "ENV\tDB_PASSWORD\t***"],
  ])("%s", (line, masked) => {
    expect(redactSecretLines([line])).toEqual([masked]);
  });
});

describe("redactSecrets on a value inside another", () => {
  test.each([
    [
      "mount -t cifs -o username=me,password=fakevalue1 //nas/a /mnt",
      "mount -t cifs -o username=me,password=*** //nas/a /mnt",
    ],
    [
      '      o: "addr=nas,username=me,password=fakevalue1"',
      '      o: "addr=nas,username=me,password=***',
    ],
    ["java -Dpassword=fakevalue1 -jar a", "java -Dpassword=*** -jar a"],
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

// A seeded generator, so a failure names the seed that reproduces it.
const random = (seed: number) => {
  let state = seed;

  return (): number => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

    return state / 2_147_483_648;
  };
};

const VALUE_CHARACTERS = `abcXYZ019;&|,=(){}<>*?#@!%^~+:/.' "\\$`.split("");

const escaped = (text: string, special: RegExp): string =>
  text.replaceAll(special, (character) => `\\${character}`);

// The ways to write one value as a single BuildKit word.
const SPELLINGS: readonly ((value: string) => string)[] = [
  (value) => escaped(value, /[\s"'\\$]/gu),
  (value) => `"${escaped(value, /["\\$]/gu)}"`,
  (value) => `'${value.replaceAll("'", "")}'`,
];

describe("an ENV value of any characters in any spelling", () => {
  test("is reported and never shows in the code frame", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const roll = random(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(roll() * items.length)];

      const word = Array.from({ length: 1 + Math.floor(roll() * 3) }, () => {
        const part = Array.from({ length: 6 }, () => pick(VALUE_CHARACTERS));

        return pick(SPELLINGS)(part.join(""));
      }).join("");

      const keyword = pick(["ENV", "ARG", "ENV A=b", "ENV A='b c'"]);
      const tail = pick(["", " C=d", ' C="d e"']);
      const line = `${keyword} DB_PASSWORD=x${word}${tail}`;

      const reported = runDockerfileRules(
        parseDockerfile(`FROM alpine:3.21\n${line}\n`),
        "Dockerfile",
        []
      ).some(({ rule }) => rule === "docker-doctor/no-secrets-in-env");

      expect({ reported, seed, shown: redactSecretLines([line]) }).toEqual({
        reported: true,
        seed,
        shown: [`${keyword} DB_PASSWORD=***${tail}`],
      });
    }
  });
});

describe("the assignment scan on one long word", () => {
  test.each(["a=", 'a="', "TOKEN=$_", 'TOKEN="$', "a,", "ENV a=`"])(
    "reads %j 40,000 times in linear time",
    (unit) => {
      const start = performance.now();
      redactSecrets(unit.repeat(40_000));

      expect(performance.now() - start).toBeLessThan(1000);
    }
  );
});
