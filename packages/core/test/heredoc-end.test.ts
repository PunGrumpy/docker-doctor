import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const rulesOf = (opener: string, body: string[], end: string): string[] =>
  runDockerfileRules(
    parseDockerfile(
      ["FROM debian:12-slim", `RUN ${opener}`, ...body, end, "USER app"].join(
        "\n"
      )
    ),
    "Dockerfile",
    []
  ).map(({ rule }) => rule);

const SCRIPT = ["apt-get update", "cd /srv", "apt-get install -y curl"];

const OPENERS = [
  {
    decoys: [" EOF", "\tEOF", "EOF ", "EOF;", "eof"],
    end: "EOF",
    run: "<<EOF",
  },
  { decoys: [" EOF", "EOF ", "\t EOF"], end: "\tEOF", run: "<<-EOF" },
  { decoys: ["EOF", " EOF", "EOF "], end: " EOF ", run: "<<' EOF '" },
  { decoys: ["EOF"], end: "EOF;", run: "<<EOF; true" },
];

// A shell runs a line that only looks like the delimiter, as in `  EOF`, as a
// command and goes on. The rules have to read what comes after it too.
describe.each(OPENERS)("a script opened by $run", ({ decoys, end, run }) => {
  const expected = rulesOf(`bash ${run}`, SCRIPT, end);

  test("is read to its end", () => {
    expect(expected).toContain("docker-doctor/clean-package-cache");
    expect(expected).toContain("docker-doctor/avoid-run-cd");
  });

  test.each(decoys)("does not end at %p", (decoy) => {
    for (let at = 0; at <= SCRIPT.length; at += 1) {
      expect(
        rulesOf(`bash ${run}`, SCRIPT.toSpliced(at, 0, decoy), end)
      ).toEqual(expected);
    }
  });
});
