import { expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines } from "../src/rules/redact-secrets";

// A seeded generator, so a failure names the seed that reproduces it.
const random = (seed: number) => {
  let state = seed;

  return (limit: number): number => {
    state = (state * 48_271) % 2_147_483_647;

    return state % limit;
  };
};

const BLANKS = ["", " ", "\t", "\u00A0", "\u0085", "\u2028", "\uFEFF"];

const HEADS = [
  "# escape=`",
  "#Escape = `",
  "# escape=\\",
  "# syntax=docker/dockerfile:1",
  "# check=skip=all",
  "# a note",
  "#!/bin/sh",
  "",
];

const readArgs = (lines: readonly string[]): string[] => {
  try {
    return parseDockerfile(lines.join("\n"), "Dockerfile").map(
      ({ args }) => args
    );
  } catch (error) {
    expect(error).toBeInstanceOf(ParseError);

    return [];
  }
};

test("a password over two lines never shows when the parser joins them", () => {
  let joined = 0;

  for (let seed = 1; seed <= 3000; seed += 1) {
    const roll = random(seed);

    const pick = (items: readonly string[]): string =>
      items[roll(items.length)];

    const lines = [
      ...Array.from({ length: roll(3) }, () => pick(BLANKS) + pick(HEADS)),
      `${pick(BLANKS)}FROM alpine:3.21`,
      `ENV DB_PASSWORD=fakevalue1${pick(["\\", "`"])}`,
      "fakevalue2",
    ];

    if (readArgs(lines).includes("DB_PASSWORD=fakevalue1fakevalue2")) {
      joined += 1;

      expect({
        lines,
        shown: redactSecretLines(lines).slice(-2),
      }).toEqual({ lines, shown: ["ENV DB_PASSWORD=***", ""] });
    }
  }

  expect(joined).toBeGreaterThan(1000);
});
