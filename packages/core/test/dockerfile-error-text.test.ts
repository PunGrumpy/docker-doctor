import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";

const parseErrorOf = (content: string): ParseError | undefined => {
  try {
    parseDockerfile(content);
  } catch (error) {
    if (error instanceof ParseError) {
      return error;
    }

    throw error;
  }

  return undefined;
};

// The message reaches the terminal, --json output and PR comments, and none
// of them masks it.
describe("the message of a Dockerfile that cannot be read", () => {
  test.each([
    [
      "a password that starts with <<",
      "FROM alpine:3.21\nRUN login --password <<fakevalue1 me\n",
      "Unterminated heredoc: the one opened on line 2 never closes.",
    ],
    [
      "a URL after <<",
      "FROM alpine:3.21\nRUN cat <<https://me:fakevalue1@git.test\n",
      "Unterminated heredoc: the one opened on line 2 never closes.",
    ],
    [
      "the value of an escape directive",
      "# escape=fakevalue1\nFROM alpine:3.21\n",
      "Invalid escape directive on line 1: the value is not a backslash or a backtick.",
    ],
  ])("does not quote %s", (_name, content, message) => {
    expect(parseErrorOf(content)?.message).toBe(
      `${message} BuildKit rejects this Dockerfile too.`
    );
  });

  // Each seed is a file of random Dockerfile syntax around a word that no
  // message holds.
  test("quotes nothing from any file", () => {
    let failures = 0;

    for (let seed = 1; seed <= 4000; seed += 1) {
      let state = seed;

      const pick = <T>(items: readonly T[]): T => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

        return items[Math.floor((state / 2_147_483_648) * items.length)];
      };

      const content = Array.from({ length: 12 }, () =>
        pick([
          "qzqzqzqz",
          "<<qzqzqzqz",
          "<<-'qzqzqzqz'",
          "\n",
          "\n# escape=",
          "\nRUN ",
          "\nCOPY ",
          "FROM alpine:3.21\n",
          "\\",
          "=",
          '"',
          " ",
        ])
      ).join("");

      const message = parseErrorOf(content)?.message;

      failures += message === undefined ? 0 : 1;
      expect({ content, message, quotes: message?.includes("qz") }).toEqual({
        content,
        message,
        quotes: message === undefined ? undefined : false,
      });
    }

    expect(failures).toBeGreaterThan(500);
  });
});
