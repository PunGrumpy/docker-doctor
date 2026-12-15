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
