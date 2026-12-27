import { describe, expect, test } from "bun:test";

import {
  findTextSecrets,
  hideSpans,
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
      `S="$(ls case && deploy --token="${FAKE_VALUE}")"; case $S in b) ls;; esac`,
      `S="$(ls case && deploy --token=***)"; case $S in b) ls;; esac`,
    ],
    [
      `S="$(grep case f)" T="$(API_TOKEN="${FAKE_VALUE}" ./x)" && echo esac`,
      `S="$(grep case f)" T="$(API_TOKEN=*** ./x)" && echo esac`,
    ],
    [
      `S="$(case $A in b) deploy --token "$B"'c d';; esac>f)"; case $A in b) ls;; esac`,
      `S="$(case $A in b) deploy --token ***;; esac>f)"; case $A in b) ls;; esac`,
    ],
    [
      `S="$(case "$A" in b) grep "c d" case; deploy --token "$B"'e f' ;; esac)"`,
      `S="$(case "$A" in b) grep "c d" case; deploy --token *** ;; esac)"`,
    ],
    [
      `S="$(time case "$A" in b) deploy --token="${FAKE_VALUE}";; esac)" ls`,
      `S="$(time case "$A" in b) deploy --token=***;; esac)" ls`,
    ],
    [
      `S="$(time -p case "$A" in b) deploy --token="${FAKE_VALUE}";; esac)" ls`,
      `S="$(time -p case "$A" in b) deploy --token=***;; esac)" ls`,
    ],
    [
      `S="$(coproc case "$A" in b) deploy --token="${FAKE_VALUE}";; esac)" ls`,
      `S="$(coproc case "$A" in b) deploy --token=***;; esac)" ls`,
    ],
    [
      `S="$(coproc P case "$A" in b) deploy --token="${FAKE_VALUE}";; esac)" ls`,
      `S="$(coproc P case "$A" in b) deploy --token=***;; esac)" ls`,
    ],
    [
      `S="$(time -- case "$A" in b) deploy --token="${FAKE_VALUE}";; esac)" ls`,
      `S="$(time -- case "$A" in b) deploy --token=***;; esac)" ls`,
    ],
    [
      `S="$(time -p -- case "$A" in b) deploy --token="${FAKE_VALUE}";; esac)" ls`,
      `S="$(time -p -- case "$A" in b) deploy --token=***;; esac)" ls`,
    ],
    [
      `S="$(if ls "a b"; then case $A in b) deploy --token="c d";; esac; fi)" ls`,
      `S="$(if ls "a b"; then case $A in b) deploy --token=***;; esac; fi)" ls`,
    ],
    [
      `[ "$(cut -d "," -f 1 f | curl -u me:"a ${FAKE_VALUE}" h)" = "ok" ] && ls`,
      `[ "$(cut -d "," -f 1 f | curl -u *** h)" = "ok" ] && ls`,
    ],
    [
      `[ "$(deploy --token "$A"'${FAKE_VALUE}' | tr "," ";")" ] && ls`,
      `[ "$(deploy --token *** | tr "," ";")" ] && ls`,
    ],
    [
      `[ "$(API_TOKEN=${FAKE_VALUE} deploy --now)" = "ok" ] && ls`,
      `[ "$(API_TOKEN=*** deploy --now)" = "ok" ] && ls`,
    ],
    [
      `[ "a\`API_TOKEN=${FAKE_VALUE} deploy --now\`" ] && ls`,
      `[ "a\`API_TOKEN=*** deploy --now\`" ] && ls`,
    ],
    [
      String.raw`["sh", "-c", "S=$(su a -c 'deploy --token \"b c\" go')"]`,
      String.raw`["sh", "-c", "S=$(su a -c 'deploy --token *** go')"]`,
    ],
    [
      String.raw`["sh", "-c", "S=$(su a -c 'deploy --token '\\''b c'\\'' go')"]`,
      String.raw`["sh", "-c", "S=$(su a -c 'deploy --token *** go')"]`,
    ],
    [
      String.raw`sh -c "S=\"\$(deploy \"--token=${FAKE_VALUE}\" go)\" && ls"`,
      String.raw`sh -c "S=\"\$(deploy \"--token=*** go)\" && ls"`,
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

const ESCAPED_QUOTE = String.raw`'\''`;

const WRAPPERS: readonly ((command: string) => string)[] = [
  (command) => `S="$(${command})"`,
  (command) => `S=$(${command})`,
  (command) => `echo "a $(${command}) b" "c d"`,
  (command) => `if [ -n "$(${command})" ]; then ls "e f"; fi`,
  (command) => `[ "$(cut -d "," f | ${command})" = "g h" ] && ls`,
  (command) => `[ "i$(${command} | tr "," ";")" ] && ls`,
  (command) => `(cd "/a b" && S="$(${command})" ls)`,
  (command) => `S="$(case "$A" in b) ${command} ;; esac)"`,
  (command) => `S="$(case $A in b) ${command};; esac>c)" && case d in esac`,
  (command) => `S="$(ls case && ${command})" && case $S in b) ls;; esac`,
  (command) => `S="$(echo "$A" \${B%)} && ${command})"`,
  (command) => `su me -c '${command.replaceAll("'", ESCAPED_QUOTE)}' "a b"`,
];

interface Sample {
  command: string;
  inAll: (command: string) => string;
  password: string;
}

const createSample = (seed: number, characters: readonly string[]): Sample => {
  const roll = createRandom(seed);

  const pick = <T>(items: readonly T[]): T =>
    items[Math.floor(roll() * items.length)];

  const password = `_a${Array.from({ length: 12 }, () => pick(characters)).join("")}`;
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

  return { command, inAll, password };
};

test("a command in double quotes is masked as it is by itself", () => {
  for (let seed = 1; seed <= 500; seed += 1) {
    const { command, inAll, password } = createSample(seed, CHARACTERS);
    const alone = shownIn(command)?.slice("RUN ".length) ?? "";

    expect(alone).not.toContain(password);
    expect({ seed, shown: shownIn(inAll(command)) }).toEqual({
      seed,
      shown: `RUN ${inAll(alone)}`,
    });
  }
});

// What the mask leaves of a password, with a star for each hidden character.
const leftOf = (password: string, text: string): string => {
  const at = text.indexOf(password);

  return hideSpans(text, findTextSecrets(text)).slice(at, at + password.length);
};

test("a password in a string of an array is hidden as it is in a shell", () => {
  const characters = CHARACTERS.filter((character) => character !== "'");

  for (let seed = 1; seed <= 500; seed += 1) {
    const { command, inAll, password } = createSample(seed, characters);
    const line = `RUN ["sh", "-c", ${JSON.stringify(inAll(command))}]`;

    expect({ left: leftOf(password, line), line }).toEqual({
      left: leftOf(password, command),
      line,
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
  ["strings in an array", ['["a"', `, "$(b 'c')"`.repeat(COUNT), "]"].join("")],
  ["arrays that never end", `["a", "$(b 'c')", `.repeat(COUNT)],
  ["brackets in front of a string", `["[`.repeat(COUNT)],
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
