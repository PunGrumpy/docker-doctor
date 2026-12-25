import { describe, expect, test } from "bun:test";

import { redactSecretLines } from "../src/rules/redact-secrets";
import { cpuMilliseconds } from "./cpu-time";
import { createRandom } from "./random";

const DIRECTIVES = ["# escape=`", "# escape=\\", "FROM alpine:3.21"];

// Each opener, and the line that ends its heredoc.
const OPENERS = [
  ["RUN <<EOF", "EOF"],
  ["RUN <<-EOF", "\tEOF"],
  ["RUN bash <<'EOF'", "EOF"],
  ["ONBUILD RUN <<EOF", "EOF"],
  ['COPY <<"EOF" /app/run.sh', "EOF"],
] as const;

const OTHER_LINES = [
  "",
  "# it's a note",
  "set -eu",
  'echo "it\'s up"',
  "ls | wc -l",
  "cat <<X",
  "ENV A=b",
];

// A command whose password goes over two lines, and how it is shown.
const COMMANDS = [
  [
    ['API_KEY="fakevalue1', 'fakevalue2" ./run'],
    ["API_KEY=***", " ./run"],
  ],
  [
    ["login --password 'fakevalue1", "fakevalue2' --port 80"],
    ["login --password ***", " --port 80"],
  ],
  [
    ["login --password \\", "  fakevalue1 --port 80"],
    ["login --password \\", "  *** --port 80"],
  ],
  [
    ["mysql -pfakevalue1\\", "fakevalue2 -e quit"],
    ["mysql -p***", " -e quit"],
  ],
] as const;

describe("a password over two lines of a heredoc", () => {
  test("never shows, and every other line stays as written", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const roll = createRandom(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(roll() * items.length)];

      const others = (): string[] =>
        Array.from({ length: Math.floor(roll() * 4) }, () => pick(OTHER_LINES));

      const [opener, end] = pick(OPENERS);
      const [written, shown] = pick(COMMANDS);
      const before = [pick(DIRECTIVES), "RUN <<EMPTY", "EMPTY", opener];
      const [above, below] = [others(), others()];
      const after = [end, "RUN echo done", "USER app"];

      expect({
        seed,
        shown: redactSecretLines([
          ...before,
          ...above,
          ...written,
          ...below,
          ...after,
        ]),
      }).toEqual({
        seed,
        shown: [...before, ...above, ...shown, ...below, ...after],
      });
    }
  });

  test.each([
    ["FROM alpine:3.21", "\\"],
    ["# escape=`", "`"],
  ])("never shows when %s stands above a lone %s", (first, mark) => {
    for (const above of [[mark], [mark, ` ${mark} `], [mark, "# note", mark]]) {
      for (const [opener, end] of OPENERS) {
        for (const [written, shown] of COMMANDS) {
          const before = [first, ...above, opener];

          expect(redactSecretLines([...before, ...written, end])).toEqual([
            ...before,
            ...shown,
            end,
          ]);
        }
      }
    }
  });

  test("never shows in the second heredoc of a line", () => {
    expect(
      redactSecretLines([
        "RUN cat <<ONE - <<TWO",
        "it's one",
        "ONE",
        'API_KEY="fakevalue1',
        'fakevalue2"',
        "TWO",
      ])
    ).toEqual([
      "RUN cat <<ONE - <<TWO",
      "it's one",
      "ONE",
      "API_KEY=***",
      "",
      "TWO",
    ]);
  });

  test("never shows when its quote opens where another password ends", () => {
    expect(
      redactSecretLines([
        "RUN <<EOF",
        "export TOKEN='fakevalue1",
        "export TOKEN=''abfakevalue2",
        "EOF",
      ])
    ).toEqual(["RUN <<EOF", "export TOKEN=***", "", "EOF"]);
  });
});

// `env` runs a command here. A Dockerfile in a heredoc can use any letter case.
const SMALL_KEYWORDS = ["env", "  env", "\tenv", "arg", "label"];

const VALUES = [
  "fakevalue1",
  "'fake value1'",
  '"fake, value1"',
  '"fake\\value1"',
];

describe("a heredoc line that opens with a keyword in small letters", () => {
  test.each(DIRECTIVES)("hides its password below %s", (directive) => {
    for (const [opener, end] of OPENERS) {
      for (const keyword of SMALL_KEYWORDS) {
        for (const value of VALUES) {
          const above = [directive, opener, `${keyword} A=b`];

          expect(
            redactSecretLines([
              ...above,
              `${keyword} DB_PASSWORD=${value} ./run`,
              end,
            ])
          ).toEqual([...above, `${keyword} DB_PASSWORD=*** ./run`, end]);
        }
      }
    }
  });

  test.each([
    ["# escape=`", "`"],
    ["# escape=\\", "\\"],
  ])(
    "hides a password that a line break splits below %s",
    (directive, mark) => {
      expect(
        redactSecretLines([
          directive,
          "RUN <<EOF",
          `env DB_PASSWORD=fake${mark}`,
          "value1 ./run",
          "EOF",
        ])
      ).toEqual([
        directive,
        "RUN <<EOF",
        "env DB_PASSWORD=***",
        " ./run",
        "EOF",
      ]);
    }
  );
});

describe("the scan of a heredoc", () => {
  test.each(["it's", '"', '\\"', "a=\\", "RUN <<X", "# '"])(
    "reads 40,000 lines of %s in linear time",
    (line) => {
      const lines = Array.from({ length: 40_000 }, () => line);

      const milliseconds = cpuMilliseconds(() => {
        redactSecretLines(["RUN <<EOF", ...lines, "EOF"]);
      });

      expect(milliseconds).toBeLessThan(4000);
    }
  );
});
