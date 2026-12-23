import { describe, expect, test } from "bun:test";

import {
  findTextSecrets,
  redactSecretLines,
} from "../src/rules/redact-secrets";
import { cpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

const FAKE_VALUE = "Fk3v4lu3Zq9Xw7";

const shownIn = (script: string): string | undefined =>
  redactSecretLines([`RUN ${script}`]).at(0);

describe("a secret in a command that stands in double quotes", () => {
  test.each([
    [
      `S="$(deploy --token="${FAKE_VALUE}" go)" && ls`,
      `S="$(deploy --token=*** go)" && ls`,
    ],
    [
      `S="$(curl "https://h.test/x?token=${FAKE_VALUE}" -o "y z")" && ls`,
      `S="$(curl "https://h.test/x?***" -o "y z")" && ls`,
    ],
    [
      `S=\`deploy --token="${FAKE_VALUE}" go\` && ls`,
      `S=\`deploy --token=*** go\` && ls`,
    ],
    [
      `S="\`deploy --token="${FAKE_VALUE}" go\`" && ls`,
      `S="\`deploy --token=*** go\`" && ls`,
    ],
    [
      `echo "a $(deploy --token='b "c' "d") e" 'f'`,
      `echo "a $(deploy --token=*** "d") e" 'f'`,
    ],
    [
      `S="$(echo "$((1 + 2))" | deploy --token="a) b" go)" && ls`,
      `S="$(echo "$((1 + 2))" | deploy --token=*** go)" && ls`,
    ],
    [
      `S="$(case "$A" in w) deploy --token="${FAKE_VALUE}" go ;; esac)" && ls`,
      `S="$(case "$A" in w) deploy --token=*** go ;; esac)" && ls`,
    ],
    [
      `S="$(case $A in (w|x) case b in *) deploy --token="${FAKE_VALUE}";; esac;; esac)" ls`,
      `S="$(case $A in (w|x) case b in *) deploy --token=***;; esac;; esac)" ls`,
    ],
    [
      `S="$(ls | echo \`case a in *) deploy --token="${FAKE_VALUE}";; esac\`)" ls`,
      `S="$(ls | echo \`case a in *) deploy --token=***;; esac\`)" ls`,
    ],
    [
      `S="$("$A" \${B%)} \${C#(} | deploy --token="${FAKE_VALUE}" go)" && ls`,
      `S="$("$A" \${B%)} \${C#(} | deploy --token=*** go)" && ls`,
    ],
    [
      `S="$(echo "\${A:-$(id -u "b)")}" | deploy --token="${FAKE_VALUE}")" && ls`,
      `S="$(echo "\${A:-$(id -u "b)")}" | deploy --token=***)" && ls`,
    ],
    [
      `S="$(grep case f; deploy --token="${FAKE_VALUE}" go)" && ls`,
      `S="$(grep case f; deploy --token=*** go)" && ls`,
    ],
    [
      `API_KEY="abc$(id -u "me")def" MODE="prod" ./run`,
      `API_KEY=*** MODE="prod" ./run`,
    ],
    [
      `API_KEY="$(cat "/run/secrets/key")" ./run "a b"`,
      `API_KEY="$(cat "/run/secrets/key")" ./run "a b"`,
    ],
  ])("is all that is masked in %s", (script, shown) => {
    expect(shownIn(script)).toBe(`RUN ${shown}`);
  });

  test("is masked below a backtick directive", () => {
    expect(
      redactSecretLines([
        "# escape=`",
        `RUN S="$(deploy --token="${FAKE_VALUE}" go)" \``,
        "  && ls",
      ])
    ).toEqual(["# escape=`", 'RUN S="$(deploy --token=*** go)" `', "  && ls"]);
  });
});

const CHARACTERS = `abcXYZ019;&|,=(){}<>*?#@!%^~+:/.' `.split("");

// Each `·` is where the password goes.
const COMMANDS = [
  'deploy --token="·" go',
  'deploy --token "·" "a b"',
  'PGPASSWORD="·" psql -c "select 1"',
  'curl "https://h.test/x?token=·" -o y',
  'curl -u "me:·" https://h.test/x',
  'curl -H "Authorization: Bearer ·" https://h.test/x',
  'mysql -p"·" db',
  'echo "root:·" | chpasswd',
  'npm config set _authToken "·"',
  'docker login -p "·" r.test',
];

const WRAPPERS: readonly ((command: string) => string)[] = [
  (command) => `S="$(${command})"`,
  (command) => `S=$(${command})`,
  (command) => `echo "a $(${command}) b" "c d"`,
  (command) => `if [ -n "$(${command})" ]; then ls "e f"; fi`,
  (command) => `(cd "/a b" && S="$(${command})" ls)`,
  (command) => `S="$(case "$A" in b) ${command} ;; esac)"`,
  (command) => `S="$(echo "$A" \${B%)} && ${command})"`,
];

test("a command in double quotes is masked as it is by itself", () => {
  for (let seed = 1; seed <= 500; seed += 1) {
    const roll = createRandom(seed);

    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(roll() * items.length)];

    const password = `_a${Array.from({ length: 12 }, () => pick(CHARACTERS)).join("")}`;
    const command = pick(COMMANDS).replace("·", () => password);

    const wrappers = Array.from({ length: 1 + Math.floor(roll() * 3) }, () =>
      pick(WRAPPERS)
    );

    const inAll = (text: string): string => {
      let wrapped = text;

      for (const wrap of wrappers) {
        wrapped = wrap(wrapped);
      }

      return wrapped;
    };

    const alone = shownIn(command)?.slice("RUN ".length) ?? "";

    expect(alone).not.toContain(password);
    expect({ seed, shown: shownIn(inAll(command)) }).toEqual({
      seed,
      shown: `RUN ${inAll(alone)}`,
    });
  }
});

const PIECES = [
  '"',
  '"$(',
  ')"',
  "`",
  "(",
  ")",
  "'",
  "\\",
  " ",
  "TOKEN=",
  "a",
  "https://h.test/?token=",
  "--password ",
  "&& ",
];

test("each secret is a part of the text", () => {
  for (let seed = 1; seed <= 3000; seed += 1) {
    const roll = createRandom(seed);

    const text = Array.from(
      { length: 1 + Math.floor(roll() * 14) },
      () => PIECES[Math.floor(roll() * PIECES.length)]
    ).join("");

    const outside = findTextSecrets(text).filter(
      ({ end, start }) => !(start >= 0 && start <= end && end <= text.length)
    );

    expect({ outside, text }).toEqual({ outside: [], text });
  }
});

const TIMEOUT_MS = 60_000;
const COUNT = 10_000;

test.each([
  ["commands in strings", 'S="$(a "b")" '.repeat(COUNT)],
  ["commands in one string", ['"', '$(a "b")'.repeat(COUNT), '"'].join("")],
  ["commands in each other", '"$(a "b" '.repeat(COUNT) + ')"'.repeat(COUNT)],
  ["strings that never close", '"$(a "b" '.repeat(COUNT)],
  ["brackets", ['"$(', "(".repeat(COUNT), ")".repeat(COUNT), ')"'].join("")],
  ["backticks", '"`a "b"`" '.repeat(COUNT)],
  [
    "patterns of a case",
    ['"$(case a in ', 'b) c "d" ;; '.repeat(COUNT), 'esac)"'].join(""),
  ],
  ["cases in each other", `${'"$(case a in b) '.repeat(COUNT)}esac`],
  ["parameters", ['"$(a ', `\${B%)}`.repeat(COUNT), ')"'].join("")],
  ["parameters in each other", ['"$(a ', `\${B:-`.repeat(COUNT)].join("")],
])(
  "ten thousand %s are read in linear time",
  (_name, script) => {
    const milliseconds = cpuMilliseconds(() => {
      shownIn(script);
    });

    expect(milliseconds).toBeLessThan(2000);
  },
  TIMEOUT_MS
);
