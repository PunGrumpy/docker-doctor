import { describe, expect, test } from "bun:test";

import {
  getEscapeCharacter,
  parseDockerfileDirectives,
} from "../src/parsers/dockerfile-directives";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { GO_SPACES } from "./go-spaces";

// The four that Go's `\s` matches.
const REGEXP_SPACES = new Set(["\t", "\f", "\r", " "]);

const rulesOn = (content: string): string[] =>
  runDockerfileRules(parseDockerfile(content), "Dockerfile", []).map(
    ({ rule }) => rule
  );

// With a backtick escape the image runs as root. With a backslash BuildKit
// rejects the file, since `ot` is no instruction.
const splitUser = (directive: string): string =>
  [directive, "FROM node:22", "USER ro`", "ot"].join("\n");

describe("blanks in an escape directive", () => {
  test.each(GO_SPACES)("$code may stand before the #", ({ blank }) => {
    const content = splitUser(`${blank}${blank}# escape=\``);

    expect(rulesOn(content)).toContain("docker-doctor/no-root-user");
  });

  test.each(GO_SPACES)("$code may stand after the #", ({ blank }) => {
    const content = splitUser(`#${blank}${blank}escape=\``);

    expect(rulesOn(content)).toContain("docker-doctor/no-root-user");
  });

  test.each(GO_SPACES)(
    "$code before the = keeps the directive only when Go's \\s matches it",
    ({ blank }) => {
      expect(getEscapeCharacter(`# escape${blank}=\``, "Dockerfile")).toBe(
        REGEXP_SPACES.has(blank) ? "`" : "\\"
      );
    }
  );

  // BuildKit reads these as comments, so the backslash joins the USER line to
  // the RUN above it and the image runs as root.
  test.each([
    { directive: "# escape\u00A0=`", name: "a no-break space before the =" },
    { directive: "#\uFEFFescape=`", name: "a byte order mark after the #" },
  ])("$name makes it a comment", ({ directive }) => {
    const content = [
      directive,
      "FROM node:22",
      "RUN echo \\",
      "USER node",
    ].join("\n");

    expect(rulesOn(content)).toContain("docker-doctor/no-root-user");
  });

  test.each(GO_SPACES.filter(({ blank }) => blank !== "\r"))(
    "$code alone is a value, so the directives below it count",
    ({ blank }) => {
      const content = splitUser(`# check=${blank}\n# escape=\``);

      expect(rulesOn(content)).toContain("docker-doctor/no-root-user");
    }
  );

  test.each(["", "\r", "\r\r"])(
    "nothing before the line end %j is no value, so the block ends",
    (lineEnd) => {
      const content = `# check=${lineEnd}\n# escape=\`\nFROM node:22`;

      expect(getEscapeCharacter(content, "Dockerfile")).toBe("\\");
    }
  );

  test("an escape directive with a blank value is refused, as in BuildKit", () => {
    expect(() => parseDockerfile("# escape= \nFROM node:22")).toThrow(
      "Invalid escape directive on line 1: the value is not a backslash or a backtick"
    );
  });

  test("an indented comment is no syntax directive", () => {
    const content = "  # syntax=example.com/frontend\nFROM node:22";

    expect(parseDockerfileDirectives(content)).toEqual({});
  });
});
