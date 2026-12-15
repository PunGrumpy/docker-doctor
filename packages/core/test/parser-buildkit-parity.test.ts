import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const ENV_SECRET = "ENV DB_PASSWORD=hunter2x";

const secretLines = (lines: string[]) =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", [])
    .filter(({ rule }) => rule === "docker-doctor/no-secrets-in-env")
    .map(({ line }) => line);

const summarize = (lines: string[]) =>
  parseDockerfile(lines.join("\n")).map(
    ({ args, instruction, line }) => `${line} ${instruction} ${args}`
  );

describe("line continuation", () => {
  test.each(["C:\\\\", "C:\\\\\\", "C:\\\\  "])(
    "an escaped backslash ends the line: %j",
    (path) => {
      expect(
        secretLines([
          "FROM alpine:3.21",
          `COPY a.txt ${path}`,
          ENV_SECRET,
          "USER nobody",
        ])
      ).toEqual([3]);
    }
  );

  test("an escaped backtick ends the line when the directive sets it", () => {
    expect(
      secretLines([
        "# escape=`",
        "FROM alpine:3.21",
        "COPY a.txt C:``",
        ENV_SECRET,
      ])
    ).toEqual([4]);
  });

  test("a single trailing backslash continues the line", () => {
    expect(
      summarize(["FROM alpine:3.21", "RUN echo a\\", "  b", "USER nobody"])
    ).toEqual(["1 FROM alpine:3.21", "2 RUN echo a b", "4 USER nobody"]);
  });

  test("a line that is only a backslash continues the instruction", () => {
    expect(
      summarize(["FROM alpine:3.21", "RUN echo a \\", "  \\", "  && echo b"])
        .at(-1)
        ?.replaceAll(/\s+/gu, " ")
    ).toBe("2 RUN echo a && echo b");
  });
});

describe("heredoc openers", () => {
  test.each([
    "ONBUILD COPY <<EOF /x",
    "ONBUILD ADD <<EOF /x",
    "onbuild run <<EOF",
  ])("%s opens a heredoc", (opener) => {
    const instructions = parseDockerfile(
      ["FROM alpine:3.21", opener, "FROM users;", "EOF", ENV_SECRET].join("\n")
    );

    expect(instructions.map(({ instruction }) => instruction)).toEqual([
      "FROM",
      "ONBUILD",
      "ENV",
    ]);
  });

  test("<< in another ONBUILD trigger does not open a heredoc", () => {
    expect(
      secretLines(["FROM alpine:3.21", "ONBUILD CMD cat <<EOF", ENV_SECRET])
    ).toEqual([3]);
  });

  test.each([
    { opener: "<<\\EOF", terminator: "EOF" },
    { opener: "<<-E\\OF", terminator: "EOF" },
    { opener: "<<\\\\EOF", terminator: "\\EOF" },
    { opener: "<<'\\EOF'", terminator: "\\EOF" },
  ])("RUN $opener ends at $terminator", ({ opener, terminator }) => {
    expect(
      secretLines([
        "FROM alpine:3.21",
        `RUN ${opener}`,
        "FROM users;",
        terminator,
        ENV_SECRET,
      ])
    ).toEqual([5]);
  });
});
