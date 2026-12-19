import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

// The rules that read the commands of a RUN.
const SHELL_RULES = [
  "docker-doctor/avoid-run-cd",
  "docker-doctor/clean-package-cache",
  "docker-doctor/combine-apt-update-install",
  "docker-doctor/use-pipefail",
];

const findings = (lines: string[]) =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []).map(
    ({ line, rule }) => `${line} ${rule}`
  );

const shellFindings = (lines: string[]) =>
  findings(lines).filter((finding) =>
    SHELL_RULES.some((rule) => finding.endsWith(rule))
  );

const instructionsOf = (run: string) =>
  parseDockerfile(["FROM alpine:3.21", run, "USER app"].join("\n")).map(
    ({ instruction }) => instruction
  );

const BODY = [
  "apt-get install -y curl | tee /var/log/install.log",
  "make; cd /srv",
  "EOF",
  "USER nobody",
];

describe("a heredoc on a file descriptor", () => {
  const PYTHON = [
    "FROM python:3.12-slim",
    "RUN 3<<EOF python3 /dev/fd/3",
    "from pathlib import Path",
    "print(Path.cwd())",
    "EOF",
    "RUN cd /srv",
    "USER app",
  ];

  test("keeps its body out of the instructions", () => {
    expect(
      parseDockerfile(PYTHON.join("\n")).map(
        ({ instruction, line }) => `${line} ${instruction}`
      )
    ).toEqual(["1 FROM", "2 RUN", "6 RUN", "7 USER"]);
  });

  test("reports no base image for a Python import and keeps findings on their lines", () => {
    const found = findings(PYTHON);

    expect(found).not.toContain("3 docker-doctor/pin-image-version");
    expect(found).toContain("6 docker-doctor/avoid-run-cd");
  });

  test("is data for the shell rules", () => {
    expect(
      findings([
        "FROM debian:12-slim",
        "RUN cat 3<<EOF",
        "apt-get update",
        "apt-get install -y curl",
        "EOF",
        "USER app",
      ]).filter((finding) => SHELL_RULES.some((rule) => finding.endsWith(rule)))
    ).toEqual([]);
  });

  test.each([
    "sh -c 'cat /dev/fd/3 > /tmp/notes.txt' 3<<EOF",
    "bash -c 'cat /dev/fd/3' 3<<EOF",
  ])("is data for the shell rules after RUN %s", (run) => {
    expect(
      shellFindings(["FROM python:3.12-slim", `RUN ${run}`, ...BODY])
    ).toEqual([]);
  });

  test("on descriptor 0 is a script the shell runs, like RUN <<EOF", () => {
    expect(
      shellFindings([
        "FROM debian:12-slim",
        "RUN 0<<EOF",
        "make; cd /srv",
        "EOF",
      ])
    ).toEqual(["2 docker-doctor/avoid-run-cd"]);
  });

  test.each(["3<<EOF sh /dev/fd/3", "3<<EOF bash -e /dev/fd/3"])(
    "is a script when RUN %s gives a shell its descriptor",
    (run) => {
      expect(
        shellFindings([
          "FROM debian:12-slim",
          `RUN ${run}`,
          "make; cd /srv",
          "EOF",
        ])
      ).toEqual(["2 docker-doctor/avoid-run-cd"]);
    }
  );

  test("is data when the shell reads another descriptor", () => {
    expect(
      shellFindings([
        "FROM debian:12-slim",
        "RUN 3<<EOF sh /dev/fd/4",
        "make; cd /srv",
        "EOF",
      ])
    ).toEqual([]);
  });

  // BuildKit runs a RUN that is one heredoc word as a script, whatever its
  // descriptor.
  test("is a script when it is the whole command", () => {
    expect(
      shellFindings([
        "FROM debian:12-slim",
        "RUN 3<<EOF",
        "make; cd /srv",
        "EOF",
      ])
    ).toEqual(["2 docker-doctor/avoid-run-cd"]);
  });
});

describe("a script on stdin beside data on another descriptor", () => {
  const SCRIPT = ["apt-get install -y curl | tee /tmp/log"];
  const DATA = ["from pathlib import Path", "make; cd /x"];

  // The script body alone gives these. `avoid-run-cd` would come from DATA.
  const SCRIPT_FINDINGS = [
    "2 docker-doctor/clean-package-cache",
    "2 docker-doctor/combine-apt-update-install",
    "2 docker-doctor/use-pipefail",
  ];

  test.each([
    ["sh 3<<DATA <<EOF", [...DATA, "DATA", ...SCRIPT, "EOF"]],
    ["3<<DATA sh <<EOF", [...DATA, "DATA", ...SCRIPT, "EOF"]],
    ["sh <<EOF 3<<DATA", [...SCRIPT, "EOF", ...DATA, "DATA"]],
    ["bash 3<<DATA <<SCRIPT", [...DATA, "DATA", ...SCRIPT, "SCRIPT"]],
  ])("RUN %s reads only the stdin body as script", (run, body) => {
    const lines = ["FROM debian:12-slim", `RUN ${run}`, ...body, "USER app"];

    expect(findings(lines)).not.toContain("3 docker-doctor/pin-image-version");
    expect(shellFindings(lines).toSorted()).toEqual(SCRIPT_FINDINGS);
  });

  test("the shell after two stdin openers reads the last body", () => {
    expect(
      shellFindings([
        "FROM debian:12-slim",
        "RUN <<A <<B sh",
        "make; cd /x",
        "A",
        ...SCRIPT,
        "B",
        "USER app",
      ]).toSorted()
    ).toEqual(SCRIPT_FINDINGS);
  });

  test("the last of two stdin heredocs is the script, as a shell reads it", () => {
    expect(
      shellFindings([
        "FROM debian:12-slim",
        "RUN sh <<ONE <<TWO",
        "make; cd /x",
        "ONE",
        ...SCRIPT,
        "TWO",
        "USER app",
      ]).toSorted()
    ).toEqual(SCRIPT_FINDINGS);
  });
});

describe("shell arithmetic with <<", () => {
  test("$(( 1<<3 )) opens a heredoc that never closes, as BuildKit reads it", () => {
    expect(() =>
      parseDockerfile(
        ["FROM alpine:3.21", "RUN echo $(( 1<<3 ))", "USER app"].join("\n")
      )
    ).toThrow(ParseError);
  });

  // BuildKit takes no word with another `<` after `<<` as an opener.
  test.each([
    "RUN echo $(( 1<<2<3 ))",
    "RUN echo $(( 1<<2<<1 ))",
    "RUN echo $(( 1<<2<=4 ))",
    "RUN echo $(( 1 << 2<3 ))",
  ])("%s opens nothing", (run) => {
    expect(instructionsOf(run)).toEqual(["FROM", "RUN", "USER"]);
  });

  test.each([
    "RUN echo $(( 1<<2>3 ))",
    "RUN echo $(( 1<<2|1 ))",
    "RUN echo $(( 1<<2&1 ))",
  ])("%s opens a heredoc that never closes", (run) => {
    expect(() => instructionsOf(run)).toThrow(ParseError);
  });

  test("$((1<<3)) opens nothing, as the digits do not start a word", () => {
    expect(
      parseDockerfile(
        ["FROM alpine:3.21", "RUN echo $((1<<3))", "USER app"].join("\n")
      ).map(({ instruction }) => instruction)
    ).toEqual(["FROM", "RUN", "USER"]);
  });
});

test("separate words still open one heredoc each", () => {
  expect(
    parseDockerfile(
      [
        "FROM alpine:3.21",
        "COPY <<FILE1 <<FILE2 /tmp/",
        "FROM one",
        "FILE1",
        "FROM two",
        "FILE2",
        "USER app",
      ].join("\n")
    ).map(({ instruction }) => instruction)
  ).toEqual(["FROM", "COPY", "USER"]);
});
