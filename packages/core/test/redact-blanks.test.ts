import { describe, expect, test } from "bun:test";

import { redactSecretLines } from "../src/rules/redact-secrets";

const BYTE_ORDER_MARK = "\u{FEFF}";

// Every blank Unicode knows, without the newline, which ends the line.
const BLANKS = Array.from({ length: 0x30_01 }, (_, code) =>
  String.fromCodePoint(code)
).filter((character) => /[^\n\P{White_Space}]/u.test(character));

// The blanks that end a keyword, and the key of `ENV KEY value`.
const SEPARATORS = ["\t", "\v", "\f", "\r", " "];

const codeOf = (character: string): string =>
  `U+${(character.codePointAt(0) ?? 0).toString(16).padStart(4, "0")}`;

const named = (characters: readonly string[]): [string, string][] =>
  characters.map((character) => [codeOf(character), character]);

// BuildKit drops any blank in front of an instruction and a byte order mark
// in front of the file. The mask knew only the space and the tab, so the code
// frame printed the value of an ENV behind any other.
describe("the code frame masks a value next to an unusual blank", () => {
  test("Unicode has 24 blanks beside the newline", () => {
    expect(BLANKS).toHaveLength(24);
  });

  test.each(named([BYTE_ORDER_MARK, ...BLANKS]))(
    "%s in front of the instruction",
    (_code, blank) => {
      expect(
        redactSecretLines([
          `${blank}ENV API_KEY fakevalue1 b`,
          `${blank}ENV API_KEY=fake;value1 B=c`,
          `${blank}ONBUILD ENV API_KEY fakevalue1 b`,
          `${blank}LABEL api_key=fake;value1`,
        ])
      ).toEqual([
        `${blank}ENV API_KEY ***`,
        `${blank}ENV API_KEY=*** B=c`,
        `${blank}ONBUILD ENV API_KEY ***`,
        `${blank}LABEL api_key=***`,
      ]);
    }
  );

  test.each(named(SEPARATORS))("%s after the keyword", (_code, blank) => {
    expect(
      redactSecretLines([
        `ENV${blank}API_KEY${blank}fakevalue1${blank}b`,
        `ENV${blank}API_KEY=fake;value1${blank}B=c`,
        `ONBUILD${blank}ENV${blank}API_KEY${blank}fakevalue1`,
      ])
    ).toEqual([
      `ENV${blank}API_KEY${blank}***`,
      `ENV${blank}API_KEY=***${blank}B=c`,
      `ONBUILD${blank}ENV${blank}API_KEY${blank}***`,
    ]);
  });

  test.each(named(BLANKS))("%s between two pairs", (_code, blank) => {
    expect(
      redactSecretLines([`ENV A=1${blank}API_KEY=fake;value1${blank}B=c`])
    ).toEqual([`ENV A=1${blank}API_KEY=***${blank}B=c`]);
  });

  // BuildKit does not count the mark as a blank anywhere else.
  test("a byte order mark inside the value", () => {
    const mark = BYTE_ORDER_MARK;

    expect(
      redactSecretLines([`ENV API_KEY=${mark}fake${mark}value1 B=c`])
    ).toEqual(["ENV API_KEY=*** B=c"]);
  });

  test("a comment behind a next-line character inside the value", () => {
    expect(
      redactSecretLines(["ENV API_KEY=\\", "\u0085# note", "fakevalue1"])
    ).toEqual(["ENV API_KEY=\\", "\u0085# note", "***"]);
  });

  test.each(named([BYTE_ORDER_MARK, ...BLANKS]))(
    "a line of 100,000 %s is read in linear time",
    (_code, blank) => {
      const start = performance.now();
      redactSecretLines([`${blank.repeat(100_000)}ENV`]);

      expect(performance.now() - start).toBeLessThan(1000);
    }
  );
});
