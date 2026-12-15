import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";

const parse = (lines: string[]) => parseDockerfile(`${lines.join("\n")}\n`);

const summarize = (lines: string[]) =>
  parse(lines).map(({ args, instruction, line }) => ({
    args,
    instruction,
    line,
  }));

describe("the escape parser directive", () => {
  test("parses Docker's own Windows example into three instructions", () => {
    const instructions = parse([
      "# escape=`",
      "FROM microsoft/nanoserver",
      "COPY testfile.txt c:\\",
      "RUN dir c:\\",
    ]);

    expect(instructions.map((i) => i.instruction)).toEqual([
      "FROM",
      "COPY",
      "RUN",
    ]);
    expect(instructions[1]?.args).toBe("testfile.txt c:\\");
  });

  test("continues a line that ends in a backtick when the directive sets it", () => {
    expect(
      summarize([
        "# escape=`",
        "FROM microsoft/nanoserver",
        "RUN echo a `",
        "    && echo b",
      ])
    ).toEqual([
      { args: "microsoft/nanoserver", instruction: "FROM", line: 2 },
      { args: "echo a && echo b", instruction: "RUN", line: 3 },
    ]);
  });

  test("without the directive a backtick ends the line and a backslash continues it", () => {
    expect(
      summarize([
        "FROM alpine:3.20",
        "RUN echo a `",
        "RUN echo b \\",
        "    && echo c",
      ])
    ).toEqual([
      { args: "alpine:3.20", instruction: "FROM", line: 1 },
      { args: "echo a `", instruction: "RUN", line: 2 },
      { args: "echo b && echo c", instruction: "RUN", line: 3 },
    ]);
  });

  test("ignores the directive when it is not in the leading block", () => {
    expect(
      summarize([
        "FROM alpine:3.20",
        "# escape=`",
        "RUN echo a \\",
        "    && echo b",
      ])
    ).toEqual([
      { args: "alpine:3.20", instruction: "FROM", line: 1 },
      { args: "echo a && echo b", instruction: "RUN", line: 3 },
    ]);
  });

  test("treats an explicit backslash escape like no directive", () => {
    expect(
      summarize([
        "# escape=\\",
        "FROM alpine:3.20",
        "RUN echo a \\",
        "    && echo b",
        "RUN echo c `",
      ])
    ).toEqual([
      { args: "alpine:3.20", instruction: "FROM", line: 2 },
      { args: "echo a && echo b", instruction: "RUN", line: 3 },
      { args: "echo c `", instruction: "RUN", line: 5 },
    ]);
  });

  test("finds the directive after a leading BOM and with an uppercase key", () => {
    const instructions = parse([
      "\uFEFF# ESCAPE=`",
      "FROM microsoft/nanoserver",
      "COPY app c:\\app\\",
      "RUN echo a `",
      "    && echo b",
    ]);

    expect(instructions.map((i) => i.instruction)).toEqual([
      "FROM",
      "COPY",
      "RUN",
    ]);
    expect(instructions[2]?.args).toBe("echo a && echo b");
  });

  test("keeps the USER instruction after a Windows path that ends in a backslash", () => {
    const instructions = parse([
      "# escape=`",
      "FROM mcr.microsoft.com/windows/servercore:ltsc2022",
      "COPY app c:\\app\\",
      "USER ContainerUser",
    ]);

    expect(instructions.map((i) => i.instruction)).toEqual([
      "FROM",
      "COPY",
      "USER",
    ]);
    expect(instructions[1]?.args).toBe("app c:\\app\\");
    expect(instructions[2]).toMatchObject({
      args: "ContainerUser",
      instruction: "USER",
      line: 4,
    });
  });

  test("ignores the directive after a shebang, as BuildKit's parser does", () => {
    expect(
      summarize([
        "#!/usr/bin/env docker",
        "# escape=`",
        "FROM alpine:3.20",
        "RUN echo a \\",
        "    && echo b",
      ])
    ).toEqual([
      { args: "alpine:3.20", instruction: "FROM", line: 3 },
      { args: "echo a && echo b", instruction: "RUN", line: 4 },
    ]);
  });

  test("continues a backtick line in a file with CRLF line endings", () => {
    const instructions = parseDockerfile(
      [
        "# escape=`",
        "FROM microsoft/nanoserver",
        "RUN echo a `",
        "    && echo b",
        "",
      ].join("\r\n")
    );

    expect(instructions.map(({ args }) => args)).toEqual([
      "microsoft/nanoserver",
      "echo a && echo b",
    ]);
  });

  test("reads the directive after a syntax directive", () => {
    expect(
      summarize([
        "# syntax=docker/dockerfile:1",
        "# escape=`",
        "FROM microsoft/nanoserver",
        "RUN echo a `",
        "    && echo b",
      ])
    ).toEqual([
      { args: "microsoft/nanoserver", instruction: "FROM", line: 3 },
      { args: "echo a && echo b", instruction: "RUN", line: 4 },
    ]);
  });

  test("ignores the directive after a plain comment", () => {
    expect(
      summarize([
        "# build the app",
        "# escape=`",
        "FROM alpine:3.20",
        "RUN echo a \\",
        "    && echo b",
      ])
    ).toEqual([
      { args: "alpine:3.20", instruction: "FROM", line: 3 },
      { args: "echo a && echo b", instruction: "RUN", line: 4 },
    ]);
  });

  test("reads the directive with spaces around the equals sign", () => {
    expect(
      summarize([
        "# escape = `",
        "FROM microsoft/nanoserver",
        "RUN echo a `",
        "    && echo b",
      ])
    ).toEqual([
      { args: "microsoft/nanoserver", instruction: "FROM", line: 2 },
      { args: "echo a && echo b", instruction: "RUN", line: 3 },
    ]);
  });
});
