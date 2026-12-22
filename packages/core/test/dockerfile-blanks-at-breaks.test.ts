import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";

// Every character that Go's unicode.IsSpace accepts, without the line feed.
const GO_SPACES = [
  0x09, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x16_80, 0x20_00, 0x20_01, 0x20_02,
  0x20_03, 0x20_04, 0x20_05, 0x20_06, 0x20_07, 0x20_08, 0x20_09, 0x20_0a,
  0x20_28, 0x20_29, 0x20_2f, 0x20_5f, 0x30_00,
].map((code) => ({
  blank: String.fromCodePoint(code),
  code: `U+${code.toString(16).toUpperCase().padStart(4, "0")}`,
}));

const BYTE_ORDER_MARK = "\uFEFF";

// BuildKit keeps these between `<<` and the delimiter. Any other blank ends
// the word at `<<`, which opens nothing.
const HEREDOC_BLANKS = new Set(["\t", "\r", " "]);

const read = (lines: string[]): string[] =>
  parseDockerfile(lines.join("\n")).map(
    ({ args, instruction }) => `${instruction} ${args.replaceAll(/\s/gu, " ")}`
  );

// The backslash keeps the second line of a broken opener from being a comment.
const heredocAfter = (gap: string): string[] =>
  read(["FROM a", `RUN true <<${gap}\\#x`, "USER root", "#x"]);

describe("the blanks around a line break", () => {
  test.each(GO_SPACES)("$code separates two words", ({ blank }) => {
    const expected = ["FROM a", "ENV A=1 B=2"];

    expect(read(["FROM a", `ENV A=1${blank}\\`, "B=2"])).toEqual(expected);
    expect(read(["FROM a", "ENV A=1\\", `${blank}B=2`])).toEqual(expected);
    expect(read(["FROM a", "ENV A=1\\", `${blank}\\`, "B=2"])).toEqual(
      expected
    );
  });

  test("a byte order mark is text", () => {
    const joined = `A=1${BYTE_ORDER_MARK}B=2`;

    const [, before] = parseDockerfile(
      ["FROM a", `ENV A=1${BYTE_ORDER_MARK}\\`, "B=2"].join("\n")
    );

    const [, after] = parseDockerfile(
      ["FROM a", "ENV A=1\\", `${BYTE_ORDER_MARK}B=2`].join("\n")
    );

    expect(before?.args).toBe(joined);
    expect(after?.args).toBe(joined);
  });

  test("a byte order mark starts no keyword after the first line", () => {
    const content = `${BYTE_ORDER_MARK}FROM a\nUSER app`;

    expect(parseDockerfile(content)).toHaveLength(2);
    expect(() =>
      parseDockerfile(content.replace("USER", `${BYTE_ORDER_MARK}USER`))
    ).toThrow(ParseError);
  });
});

describe("the blanks between << and a delimiter", () => {
  test.each(GO_SPACES)("$code", ({ blank }) => {
    const opens = HEREDOC_BLANKS.has(blank);

    expect(heredocAfter(blank).includes("USER root")).toBe(!opens);
    expect(heredocAfter(`\\\n${blank}`).includes("USER root")).toBe(!opens);
  });
});
