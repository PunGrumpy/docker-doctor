import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { parseCompose } from "../src/parsers/compose-parser";
import { createRandom } from "./random";

const FILE = "compose.yaml";

const parseErrorOf = (content: string): ParseError | undefined => {
  try {
    parseCompose(content, FILE);
  } catch (error) {
    if (error instanceof ParseError) {
      return error;
    }

    throw error;
  }

  return undefined;
};

const SECRET = "fakevalue1fakevalue1";

describe("the message of a Compose file that yaml cannot read", () => {
  test.each([
    ["a block", `|${SECRET}`, "Block scalar header includes extra characters"],
    ["a folded block", `>${SECRET}`, "Block scalar header includes extra"],
    ["an alias", `*${SECRET}`, "Unresolved alias"],
    ["a tag", `!x!${SECRET} y`, "Could not resolve tag at"],
    ["a tag with no name", `!${SECRET}!`, "Unresolved tag at"],
    ["a tag with a broken escape", `!!%FF${SECRET} y`, "Unresolved tag at"],
    ["an escape", `"\\U${SECRET}"`, "Invalid escape sequence"],
  ])(
    "places a password read as %s and does not quote it",
    (_name, value, text) => {
      const message = parseErrorOf(
        `services:\n  db:\n    environment:\n      DB_PASSWORD: ${value}\n`
      )?.message;

      expect(message).toStartWith(text);
      expect(message).toMatch(/ at line 4, column \d+$/u);
      expect(message).not.toContain("fake");
    }
  );

  test.each([
    ["block mapping", "", "", 1],
    ["flow sequence", "a: [", "]", 1205],
  ])("says that the key of a %s is too long", (name, open, close, column) => {
    const key = SECRET.repeat(60);

    expect(parseErrorOf(`${open}${key}: 1${close}\n`)?.message).toBe(
      `The : indicator must be at most 1024 chars after the start of an implicit ${name} key at line 1, column ${column}`
    );
  });

  test.each([
    ['["nginx" "-g"]', "Missing , or : between flow sequence items", "1:10"],
    ['{"a" "b"}', "Missing , or : between flow map items", "1:6"],
    ["{a: : b}", "Unexpected : in flow map", "1:5"],
    ["{*x!b\n:a}", "Missing space after : in flow map", "2:1"],
    ['["a" &x : b]', "Anchors and tags must be after the : indicator", "1:9"],
  ])("names the sign that is wrong in %j", (content, text, place) => {
    const [line, column] = place.split(":");

    expect(parseErrorOf(content)?.message).toBe(
      `${text} at line ${line}, column ${column}`
    );
  });

  // Each seed is a file of random YAML syntax around words that no message
  // of yaml's own holds.
  test("quotes nothing from any file", () => {
    const syntax = `:-?[]{},#&*!|>'"%@\`\\ \n\t<=~`.split("");
    let failures = 0;

    for (let seed = 1; seed <= 4000; seed += 1) {
      const roll = createRandom(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(roll() * items.length)];

      const content = Array.from({ length: 12 }, () =>
        pick([
          () => pick(syntax),
          () => pick(syntax) + pick(syntax),
          () => "qzqzqzqz",
          () => ": qzqzqzqz",
          () => "\n  ",
          () => pick(["\\x", "\\u", "\\U", "!!", "%YAML ", "!<", "--- "]),
        ])()
      ).join("");

      const message = parseErrorOf(content)?.message;

      failures += message === undefined ? 0 : 1;
      expect({ content, message, quotes: message?.includes("qz") }).toEqual({
        content,
        message,
        quotes: message === undefined ? undefined : false,
      });
    }

    expect(failures).toBeGreaterThan(1000);
  });
});
