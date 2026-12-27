import { describe, expect, test } from "bun:test";

import {
  findCommandStringEnd,
  findShellStrings,
} from "../src/parsers/shell-strings";
import type { ShellString } from "../src/parsers/shell-strings";
import { cpuMilliseconds } from "./cpu-time";

const PIECES = ["a", "'", '"', "\\", String.raw`'\''`, `'"'"'`];
const MAX_PIECES = 6;

const IN_DOUBLE_QUOTES = String.raw`"(?:[^"\\]|\\.)*"`;

const STRING_RE = new RegExp(
  String.raw`\\.|'[^']*'|${IN_DOUBLE_QUOTES}`,
  "gsu"
);

const COMMAND_STRING_RE = new RegExp(
  String.raw`\\.|'[^']*(?:'(?:\\'|"'")'[^']*)*'|${IN_DOUBLE_QUOTES}`,
  "gsu"
);

const textsOf = (length: number): string[] =>
  length === 0
    ? [""]
    : textsOf(length - 1).flatMap((text) =>
        PIECES.map((piece) => `${text}${piece}`)
      );

const TEXTS = Array.from({ length: MAX_PIECES }, (_item, index) =>
  textsOf(index + 1)
).flat();

const matchesOf = (text: string, regex: RegExp): string =>
  Array.from(
    text.matchAll(regex),
    ({ 0: match, index }) => `${index} ${match}`
  ).join("\n");

const show = (text: string, strings: readonly ShellString[]): string =>
  strings
    .map(({ end, start }) => `${start} ${text.slice(start, end)}`)
    .join("\n");

describe("findShellStrings", () => {
  test("finds the strings of every short text", () => {
    const wrong = TEXTS.filter(
      (text) =>
        show(text, findShellStrings(text)) !== matchesOf(text, STRING_RE)
    );

    expect(wrong).toEqual([]);
  });

  test("joins the strings of a command at each apostrophe", () => {
    const wrong = TEXTS.filter(
      (text) =>
        show(text, findShellStrings(text, findCommandStringEnd)) !==
        matchesOf(text, COMMAND_STRING_RE)
    );

    expect(wrong).toEqual([]);
  });

  test.each([
    ["strings", (text: string) => findShellStrings(text)],
    [
      "strings of a command",
      (text: string) => findShellStrings(text, findCommandStringEnd),
    ],
  ])("pairs up no quote of a comment with one behind it, %s", (_name, read) => {
    const find = (text: string, from: number): string[] =>
      read(text).map(({ end, start }) => `${from + start} ${from + end}`);

    const front = "a 'b' # ";
    const comments = TEXTS.filter(({ length }) => length <= 4);

    const wrong = comments
      .flatMap((comment) => [
        [`${comment}\n`, '"a b"'],
        [`${comment}\n`, "'"],
      ])
      .filter(
        ([comment, next]) =>
          find(front + comment + next, 0).join(",") !==
          [
            ...find(front, 0),
            ...find(comment, front.length),
            ...find(next, front.length + comment.length),
          ].join(",")
      );

    expect(wrong).toEqual([]);
  });

  test("reads a `#` inside a word as a character of it", () => {
    expect(
      show("a#'b\nc' # 'd\ne'", findShellStrings("a#'b\nc' # 'd\ne'"))
    ).toBe("2 'b\nc'");
  });

  test.each([
    ["a string that never closes", '"', String.raw`\"!`],
    ["comments with an odd quote", "", `# don't\n# "\n`],
    ["one comment of many words", "", "# ' # "],
    ["comments that an apostrophe joins", "", `# 'a'\\''b\n`],
    ["strings that an apostrophe joins", "'", String.raw`'\''a`],
    ["backslashes", "", "\\"],
    ["quotes of both kinds", "", `"'`],
  ])("reads %s in linear time", (_name, first, unit) => {
    const text = `${first}${unit.repeat(200_000)}`;

    const milliseconds = cpuMilliseconds(() => {
      findShellStrings(text);
      findShellStrings(text, findCommandStringEnd);
    });

    expect(milliseconds).toBeLessThan(1000);
  });
});
