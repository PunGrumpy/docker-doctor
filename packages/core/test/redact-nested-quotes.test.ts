import { describe, expect, test } from "bun:test";

import { redactSecrets } from "../src/rules/redact-secrets";
import { cpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

const CHARACTERS = `abcXYZ019;&|,=(){}<>*?#@!%^~+:/.' "\\$`.split("");

const inDoubleQuotes = (text: string): string =>
  `"${text.replaceAll(/["\\]/gu, "\\$&")}"`;

// The ways to write a single quote inside single quotes.
const ESCAPED_QUOTE = String.raw`'\''`;
const DOUBLE_QUOTED_QUOTE = `'"'"'`;

const inSingleQuotes = (text: string, quote: string): string =>
  `'${text.replaceAll("'", quote)}'`;

// The ways to write a part of a shell word.
const SPELLINGS: readonly ((text: string) => string)[] = [
  (text) => `"${text.replaceAll(/["\\$]/gu, "\\$&")}"`,
  (text) => `'${text.replaceAll("'", "")}'`,
  (text) => text.replaceAll(/\W/gu, "\\$&"),
];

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
  "echo root:· | chpasswd",
];

// Commands that take a password hash, which often starts with a `$`.
const HASH_COMMANDS = [
  "echo root:· | chpasswd -e",
  "docker login -p · registry.test",
  "PGPASSWORD=· psql -h db",
  "npm config set _authToken · && npm ci",
  "./run --token=· --port 80",
];

// The outer shell hands on every character of the command as it is.
const inScript = (command: string): string =>
  `sh -c "${command.replaceAll(/["\\$`]/gu, "\\$&")}"`;

// The ways to put a command into another, each with quotes around it.
const WRAPPERS: readonly ((command: string) => string)[] = [
  (command) => `sh -c ${inDoubleQuotes(command)}`,
  inScript,
  (command) => `sh -c ${inSingleQuotes(command, ESCAPED_QUOTE)}`,
  (command) => `sh -c ${inSingleQuotes(command, DOUBLE_QUOTED_QUOTE)}`,
  (command) => `sh -c ${inDoubleQuotes(command)} && echo "a b"`,
  (command) => `CMD ["sh", "-c", ${inDoubleQuotes(command)}]`,
  (command) => `ENV START=${inDoubleQuotes(command)} PORT="80"`,
];

describe("a password in any quotes, in part or as a whole", () => {
  test("never shows, at any depth", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const roll = createRandom(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(roll() * items.length)];

      const plain = `_a:${Array.from({ length: 12 }, () => pick(CHARACTERS)).join("")}`;
      const cuts = [0, Math.floor(roll() * 15), Math.floor(roll() * 15), 15];

      const password = cuts
        .toSorted((a, b) => a - b)
        .slice(1)
        .map((cut, index, ends) =>
          pick(SPELLINGS)(plain.slice(ends[index - 1] ?? 0, cut))
        )
        .join("");

      const command = pick(COMMANDS);

      const wrappers = Array.from({ length: Math.floor(roll() * 4) }, () =>
        pick(WRAPPERS)
      );

      const lineWith = (value: string): string => {
        let text = command.replace("·", () => value);

        for (const wrap of wrappers) {
          text = wrap(text);
        }

        return text;
      };

      const line = lineWith(password);

      expect({ line, seed, shown: redactSecrets(line) }).toEqual({
        line,
        seed,
        shown: lineWith("***"),
      });
    }
  });

  test("never shows behind an escaped dollar sign", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const roll = createRandom(seed);

      const letters = Array.from(
        { length: 12 },
        () => CHARACTERS[Math.floor(roll() * CHARACTERS.length)]
      );

      const spell = SPELLINGS[seed % 2];
      const password = spell(`$a${letters.join("")}`);
      const command = HASH_COMMANDS[seed % HASH_COMMANDS.length];
      const line = inScript(command.replace("·", () => password));

      expect({ line, shown: redactSecrets(line) }).toEqual({
        line,
        shown: inScript(command.replace("·", "***")),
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
    [
      `sh -c 'curl -u me:"a fakevalue1" https://x.test'`,
      `sh -c 'curl -u *** https://x.test'`,
    ],
    [
      String.raw`sh -c 'login --password '\''ab"]fakevalue1'\'' --port 80'`,
      `sh -c 'login --password *** --port 80'`,
    ],
    [
      String.raw`su me -c 'API_KEY='\''a fakevalue1'\'' ./run'`,
      `su me -c 'API_KEY=*** ./run'`,
    ],
    [
      `sh -c 'login --password '"'"'a fakevalue1'"'"' --port 80'`,
      `sh -c 'login --password *** --port 80'`,
    ],
    [
      `sh -c 'API_KEY='"'"'fakevalue1'"'"' ./run "a b"'`,
      `sh -c 'API_KEY=*** ./run "a b"'`,
    ],
    [
      String.raw`echo 'password = it'\''s fakevalue1' > a && echo b`,
      `echo 'password = ***' > a && echo b`,
    ],
    [
      `curl https://x.test/get?token="a fakevalue1" -o out`,
      `curl https://x.test/get?*** -o out`,
    ],
    [`echo root:"a fakevalue1" | chpasswd`, `echo root:*** | chpasswd`],
    [
      `echo "root:a fakevalue1\nme:fakevalue1" | chpasswd`,
      `echo "root:***\nme:***" | chpasswd`,
    ],
    [`export "API_KEY=a fakevalue1" && ./run`, `export "API_KEY=***" && ./run`],
    [`export API_KEY="$A"-fakevalue1 && ./run`, `export API_KEY=*** && ./run`],
    [
      `export API_KEY="$A"-"fakevalue1" && ./run`,
      `export API_KEY=*** && ./run`,
    ],
    [
      `./run --token "$(cat a)"/"fakevalue1" --port 80`,
      `./run --token *** --port 80`,
    ],
    [
      String.raw`export API_KEY="\$fakevalue1"-"$A" && ./run`,
      `export API_KEY=***"$A" && ./run`,
    ],
    [`curl -u "$NAME:$(cat b)" https://x.test`, `curl -u *** https://x.test`],
    [
      `docker run -e 'API_KEY=a fakevalue1' app`,
      `docker run -e 'API_KEY=***' app`,
    ],
    [String.raw`API_KEY=" fakevalue1\" ./run`, `API_KEY=*** ./run`],
    [String.raw`API_KEY=";fakevalue1\"`, `API_KEY=***`],
    [
      String.raw`./run --token=" fakevalue1\" --port 80`,
      `./run --token=*** --port 80`,
    ],
    [
      String.raw`./run --token " fakevalue1\" --port 80`,
      `./run --token *** --port 80`,
    ],
  ])("is masked in %s", (line, shown) => {
    expect(redactSecrets(line)).toBe(shown);
  });

  test.each([
    String.raw`sh -c "echo \"a b\" && login --password $PW"`,
    String.raw`CMD ["sh", "-c", "echo \"it's up\" && run --port \"80\""]`,
    String.raw`LABEL about="a \"small\" image" b="c"`,
    String.raw`echo 'it'\''s up' && login --password '$PW' && echo 'don'\''t'`,
    `echo 'it'"'"'s up' && login --password "$PW" && echo 'don'"'"'t'`,
    `echo root:"$PW" | chpasswd && echo "all set"`,
    `export "API_KEY=$KEY" "PATH=/app/bin dir"`,
    `export API_KEY="$FIRST"-"$SECOND" && ./run`,
    `export API_KEY="$FIRST"$SECOND && ./run`,
    `export API_KEY="$(cat a)"-"$(cat b)" && ./run`,
    `export API_KEY="$FIRST"."$(cat b)".$THIRD && ./run`,
    `./run --token="$FIRST"/"$SECOND" --port 80`,
    `./run --token "$FIRST"/"$SECOND" --port 80`,
    `curl -u "$NAME":"$SECOND" https://x.test`,
    String.raw`API_KEY="$FIRST\" ./run`,
  ])("leaves %s as written", (line) => {
    expect(redactSecrets(line)).toBe(line);
  });
});

const TIMEOUT_MS = 60_000;

describe("the scan of quotes on a long line", () => {
  test.each([
    String.raw`"\"`,
    String.raw`\"`,
    String.raw`-u"\"`,
    String.raw`"a: b\" c" `,
    String.raw`npm set "\" `,
    String.raw`"x\"root:a b" | chpasswd `,
    `API_KEY=a"b c"`,
    `API_KEY="$A""b"`,
    `API_KEY="$A"-"$B"`,
    `API_KEY="$("b"`,
    String.raw`API_KEY="a \" `,
    `-u ""`,
    `'"`,
    String.raw`'\''`,
    `'"'"'`,
    String.raw`'a'\''b'`,
    String.raw`sh -c 'a '\''b `,
    `sh -c 'a '"'"'b `,
    `root:"a" | chpasswd `,
    `export "API_KEY=a`,
  ])(
    "reads %s 20,000 times in linear time",
    (unit) => {
      const text = unit.repeat(20_000);

      const milliseconds = cpuMilliseconds(() => {
        redactSecrets(text);
      });

      expect(milliseconds).toBeLessThan(2000);
    },
    TIMEOUT_MS
  );
});
