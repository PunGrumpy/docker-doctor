import { describe, expect, test } from "bun:test";

import { redactComposeLines } from "../src/rules/redact-compose";
import { redactSecretLines, redactSecrets } from "../src/rules/redact-secrets";
import { cpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

const FAKE = "fakevaluefakevalue1";

// The words of each command, with `·` where the password goes.
const COMMANDS: readonly (readonly string[])[] = [
  ["redis-server", "--requirepass", "·"],
  ["redis-server", "--masterauth", "·", "--port", "6380"],
  ["redis-cli", "-h", "cache", "-a", "·", "ping"],
  ["mysql", "-uroot", "-p·", "app"],
  ["sshpass", "-p", "·", "ssh", "-p", "2222", "host"],
  ["docker", "login", "-u", "me", "-p", "·", "registry.test"],
  ["login", "--password", "·", "--yes"],
  ["login", "--password=·", "--yes"],
  ["login", "-token", "·"],
  ["env", "API_KEY=·", "run"],
  ["curl", "-u", "me:·", "https://x.test"],
  ["curl", "-ume:·", "https://x.test"],
  ["npm", "config", "set", "_authToken", "·"],
];

const withPassword = (command: readonly string[], value: string): string[] =>
  command.map((word) => word.replace("·", () => value));

// `curl -u` hides the user name with the password.
const masked = (command: readonly string[]): string[] =>
  withPassword(command, "***").map((word) => word.replace("me:***", "***"));

const SEEDS = [5, 4711, 90_001, 77];
const ROUNDS = 1000;
const WORD = "k7Zq";

const PIECES = [
  ...String.raw` ,;&|'"\$#()=:@/?*!%^~<>{}[]-+._aB7`.split(""),
  "$X",
  "user=",
  "1;",
  "true ",
];

// A flag, a variable, a blank at the edge that a list of words loses, a URL, or
// a separator and a blank, which end an empty value in `AUTH=; exec app`.
const NO_LITERAL_RE = /^[-$\s]|\s$|^["']*\$|:\/\/|^[;&|]+\s/u;

// `AUTH=true; exec app` can be a script, so a switch ends the value of a variable.
const SWITCH_RE = /^(?:1|true)[\s;&|]/u;

const FORMS: readonly ((array: string) => string)[] = [
  (array) => `CMD ${array}`,
  (array) => `ENTRYPOINT ${array}`,
  (array) => `HEALTHCHECK --interval=5s CMD ${array}`,
  (array) => `    command: ${array}`,
  (array) => `    entrypoint: ${array} # note`,
];

describe("a password in a command written as an array", () => {
  test.each(COMMANDS)("is masked in %s", (...command) => {
    for (const form of FORMS) {
      const line = form(JSON.stringify(withPassword(command, FAKE)));
      const expected = form(JSON.stringify(masked(command)));

      expect(redactSecretLines([line])).toEqual([expected]);
    }
  });

  test("is masked whole when it holds blanks, quotes and separators", () => {
    const value = `a b;c&d|e,f"g'h\\i(j)k`;

    for (const command of COMMANDS) {
      const line = `CMD ${JSON.stringify(withPassword(command, value))}`;

      expect(redactSecretLines([line])).toEqual([
        `CMD ${JSON.stringify(masked(command))}`,
      ]);
    }
  });

  test.each(SEEDS)("is masked whatever it holds, seed %d", (seed) => {
    const random = createRandom(seed);

    const createPieces = (): string =>
      Array.from(
        { length: Math.floor(random() * 4) },
        () => PIECES[Math.floor(random() * PIECES.length)]
      ).join("");

    const shown: string[] = [];

    for (let round = 0; round < ROUNDS; round += 1) {
      const value = `${createPieces()}${WORD}${createPieces()}`;
      const command = COMMANDS[round % COMMANDS.length];
      const isSwitch = command[0] === "env" && SWITCH_RE.test(value);

      if (!(NO_LITERAL_RE.test(value) || isSwitch)) {
        const array = JSON.stringify(withPassword(command, value));

        shown.push(
          ...redactSecretLines([`CMD ${array}`]),
          ...redactComposeLines([
            "services:",
            "  web:",
            `    command: ${array}`,
          ])
        );
      }
    }

    expect(shown.length).toBeGreaterThan(ROUNDS);
    expect(shown.filter((line) => line.includes(WORD))).toEqual([]);
  });

  test.each([
    ["login", "--password=", "1;"],
    ["login", "--password=", "on the "],
    ["curl", "--user=", "John Doe:"],
    ["curl", "-u=", "John Doe:"],
    ["curl", "--proxy-user=", "a;b:"],
  ])("is masked in %s %s behind %j", (tool, flag, words) => {
    expect(
      redactSecretLines([`CMD ["${tool}", "${flag}${words}${FAKE}", "a"]`])
    ).toEqual([`CMD ["${tool}", "${flag}***", "a"]`]);
  });

  test("is masked in single quotes, as YAML writes them", () => {
    expect(
      redactSecrets(`command: ['redis-server', '--requirepass', '${FAKE}']`)
    ).toBe("command: ['redis-server', '--requirepass', '***']");
  });

  test("is masked on a line joined to its flag", () => {
    expect(
      redactSecretLines([
        'CMD ["redis-server", \\',
        '     "--requi\\',
        'repass", \\',
        `     "${FAKE}"]`,
      ])
    ).toEqual([
      'CMD ["redis-server", \\',
      '     "--requi\\',
      'repass", \\',
      '     "***"]',
    ]);
  });
});

describe("a script in an array", () => {
  test.each([
    ["-c", "API_KEY=· run --port 80"],
    ["-ec", "set -x;API_KEY=·;run"],
    ["/c", "login --password=· & run --port 80"],
    ["CMD-SHELL", "redis-cli -a · ping || exit 1"],
  ])("after %s keeps what follows the password", (flag, script) => {
    const lineWith = (value: string): string =>
      `CMD ${JSON.stringify(["sh", flag, script.replace("·", value)])}`;

    expect(redactSecretLines([lineWith(FAKE)])).toEqual([lineWith("***")]);
  });
});

// `[` is also the name of a command, and its words have no comma between them.
const CONDITIONS = [
  '[ "$A" = "b" ]',
  '[ "$A" ]',
  "[ '$A' != 'b' ]",
  '[[ "$A" == "b" ]]',
  '[ "$A" = "b" -a "$B" = "c" ]',
];

const COMMANDS_BEHIND = [
  `sh -c "API_KEY=${FAKE} ./build --mode prod"`,
  `psql "host=db password=${FAKE} user=me"`,
  `login --password "${FAKE}" --yes`,
  `curl -u "me:${FAKE}" "https://x.test"`,
  'ARGS="--with-credentials" ./configure --prefix=/usr',
  'adduser "--disabled-password" "app"',
  'echo "--token" "is, an option"',
];

describe("a command behind a shell test", () => {
  test.each(CONDITIONS)("is masked behind %s as it is alone", (condition) => {
    for (const command of COMMANDS_BEHIND) {
      const [alone] = redactSecretLines([`RUN ${command}`]);

      expect(redactSecretLines([`RUN ${condition} && ${command}`])).toEqual([
        alone.replace("RUN ", () => `RUN ${condition} && `),
      ]);
    }
  });

  test("shows its words", () => {
    expect(
      redactSecretLines([
        `RUN if [ "$ARCH" = "arm64" ]; then sh -c "API_KEY=${FAKE} ./build --mode prod"; fi`,
      ])
    ).toEqual([
      'RUN if [ "$ARCH" = "arm64" ]; then sh -c "API_KEY=*** ./build --mode prod"; fi',
    ]);
  });

  test("still masks a password in an array behind it", () => {
    expect(
      redactSecretLines([
        `RUN [ "$A" = "b" ] && echo '["login","--password","${FAKE}"]' ["login","--password","${FAKE}"]`,
      ])
    ).toEqual([
      `RUN [ "$A" = "b" ] && echo '["login","--password","***"]' ["login","--password","***"]`,
    ]);
  });
});

describe("an array that holds no password", () => {
  test.each([
    'CMD ["node", "server.js"]',
    'CMD ["redis-server", "--requirepass", "$REDIS_PASSWORD"]',
    'ENTRYPOINT ["docker-entrypoint.sh", "--port", "8080"]',
    String.raw`CMD ["app", "--token", "\"$TOKEN\"", "serve"]`,
    'CMD ["app", "--password", "", "serve"]',
    "    command: ['app', '--password', '', 'serve']",
    '    command: ["mysqld", "--default-authentication-plugin", "x"]',
    '    test: ["CMD", "curl", "-f", "http://localhost:8080/health"]',
    'RUN [ "$A" = "b c" ] && echo "ok, done"',
    'RUN [ "$1" = "--password" ] && echo "ok, done"',
    'CMD ["MYSQL_ALLOW_EMPTY_PASSWORD=yes exec docker-entrypoint.sh mysqld --port 3307"]',
    'CMD ["export AUTH=true; exec app --port 80"]',
    'CMD ["AUTH=; exec app --port 80"]',
    'CMD ["AUTH=&& exec app --port 80"]',
  ])("leaves %s as written", (line) => {
    expect(redactSecretLines([line])).toEqual([line]);
  });
});

describe("the array scan on a long line", () => {
  test.each([
    ["arguments", '"a", '],
    ["secret flags", '"--token", '],
    ["escaped quotes in one open string", String.raw`\"`],
    ["open arrays", '["'],
    ["shell tests", '[ "$A" = "b" ] '],
    ["words behind an array", '"] word'],
  ])("reads 40,000 %s in linear time", (_name, unit) => {
    const milliseconds = cpuMilliseconds(() => {
      redactSecrets(`CMD ["${unit.repeat(40_000)}`);
    });

    expect(milliseconds).toBeLessThan(1000);
  });
});
