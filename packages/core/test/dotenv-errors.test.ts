import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { parseDotEnv } from "../src/parsers/dotenv";

const FILE = "app/.env";

const errorOf = (content: string): Error | undefined => {
  try {
    parseDotEnv(content, FILE);
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }

    throw error;
  }

  return undefined;
};

describe("a .env file that Compose refuses", () => {
  test.each([
    ["an open quote", "A=1\nB='x", "line 2: unterminated quoted value"],
    ["a blank in a key", "A B=1", "line 1: key cannot contain a space"],
    ["a quote in a key", '\n="', "line 2: unterminated quoted value"],
    ["a sign in a key", "A!=1", "line 1: unexpected character in a key"],
  ])("gives a ParseError for %s", (_name, content, message) => {
    const error = errorOf(content);

    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ file: FILE, message });
  });
});

const PIECES = [
  "A",
  "B",
  "=",
  ":",
  "#",
  "$",
  "\\",
  "{",
  "}",
  '"',
  "'",
  "!",
  " ",
  "\t",
  "\r",
  "\n",
  "\r\n",
  "\u0000",
  "\u0085",
  "\u00A0",
  "\u2028",
  "\uFEFF",
  "export ",
  "\\0",
  "\\777",
];

// 5,000 files of up to 24 of the pieces above, the same ones on every run.
test("no .env file gives an error of another type", () => {
  let state = 20_261_222;

  const below = (limit: number): number => {
    state = (state * 48_271) % 2_147_483_647;

    return state % limit;
  };

  let refused = 0;

  for (let index = 0; index < 5000; index += 1) {
    const content = Array.from(
      { length: below(24) },
      () => PIECES[below(PIECES.length)] ?? ""
    ).join("");

    const error = errorOf(content);

    if (error !== undefined) {
      refused += 1;
      expect(error).toBeInstanceOf(ParseError);
    }
  }

  expect(refused).toBeGreaterThan(1000);
});
