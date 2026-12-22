import { describe, expect, test } from "bun:test";

import { redactSecrets } from "../src/rules/redact-secrets";

// A seeded generator, so a failure names the seed that reproduces it.
const random = (seed: number) => {
  let state = seed;

  return (): number => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

    return state / 2_147_483_648;
  };
};

const CHARACTERS = `abcXYZ019;&|,=(){}<>*?#@!%^~+:/.' "\\$`.split("");

const inDoubleQuotes = (text: string): string =>
  `"${text.replaceAll(/["\\]/gu, "\\$&")}"`;

// Each `·` is where the password goes.
const COMMANDS = [
  "login --password · --port 80",
  "PGPASSWORD=· psql -h db",
  "redis-cli -a · ping",
  "docker login -p · registry.test",
  "sshpass -p · ssh -p 2222 host",
  "npm config set _authToken · && npm ci",
  "echo hi; curl -u · https://x.test",
  "curl -u· https://x.test",
];

// The ways to put a command into another, each with quotes around it.
const WRAPPERS: readonly ((command: string) => string)[] = [
  (command) => `sh -c ${inDoubleQuotes(command)}`,
  (command) => `sh -c ${inDoubleQuotes(command)} && echo "a b"`,
  (command) => `CMD ["sh", "-c", ${inDoubleQuotes(command)}]`,
  (command) => `ENV START=${inDoubleQuotes(command)} PORT="80"`,
];

describe("a password in double quotes inside double quotes", () => {
  test("never shows, at any depth", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const roll = random(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(roll() * items.length)];

      const value = Array.from({ length: 8 }, () => pick(CHARACTERS)).join("");
      const command = pick(COMMANDS);

      const wrappers = Array.from({ length: 1 + Math.floor(roll() * 3) }, () =>
        pick(WRAPPERS)
      );

      const lineWith = (password: string): string => {
        let text = command.replace("·", () => password);

        for (const wrap of wrappers) {
          text = wrap(text);
        }

        return text;
      };

      const line = lineWith(inDoubleQuotes(`_a:${value}`));

      expect({ line, seed, shown: redactSecrets(line) }).toEqual({
        line,
        seed,
        shown: lineWith("***"),
      });
    }
  });

  test.each([
    [
      String.raw`curl -H "Authorization: Bearer \"a\" fakevalue1" https://x.test`,
      `curl -H "Authorization: ***" https://x.test`,
    ],
    [
      String.raw`echo "root:a\"fakevalue1" | chpasswd`,
      `echo "root:***" | chpasswd`,
    ],
    [
      String.raw`sh -c "echo \"root:a fakevalue1\nme:fakevalue1\" | chpasswd"`,
      String.raw`sh -c "echo \"root:***\nme:***" | chpasswd"`,
    ],
  ])("is masked in %s", (line, shown) => {
    expect(redactSecrets(line)).toBe(shown);
  });

  test.each([
    String.raw`sh -c "echo \"a b\" && login --password $PW"`,
    String.raw`CMD ["sh", "-c", "echo \"it's up\" && run --port \"80\""]`,
    String.raw`LABEL about="a \"small\" image" b="c"`,
  ])("leaves %s as written", (line) => {
    expect(redactSecrets(line)).toBe(line);
  });
});

describe("the scan of escaped quotes on a long line", () => {
  test.each([
    String.raw`"\"`,
    String.raw`\"`,
    String.raw`-u"\"`,
    String.raw`"a: b\" c" `,
    String.raw`npm set "\" `,
    String.raw`"x\"root:a b" | chpasswd `,
  ])("reads %s 20,000 times in linear time", (unit) => {
    const start = performance.now();
    redactSecrets(unit.repeat(20_000));

    expect(performance.now() - start).toBeLessThan(2000);
  });
});
