import { describe, expect, test } from "bun:test";

import { readDockerfileIgnores } from "../src/parsers/dockerfile-ignores";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { applyIgnores } from "../src/runners/apply-ignores";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const LINES = [
  "# escape=`",
  "FROM node:latest AS build",
  "# docker-doctor-ignore no-secrets-in-env -- a sample",
  "ENV DB_PASSWORD=fakevalue1 `",
  "  LEVEL=2",
  "RUN <<EOF",
  "apt-get update",
  "apt-get install -y curl",
  "EOF",
  "RUN <<-'END' cat > /etc/app.conf",
  "\tkey = value",
  "\tEND",
  "RUN npm `",
  "  install",
  "USER root",
  'CMD ["node", "server.js"]',
];

const scan = (content: string): string[] => {
  const instructions = parseDockerfile(content);
  const findings = runDockerfileRules(instructions, "Dockerfile", []);
  const ignores = readDockerfileIgnores(content, instructions);

  return applyIgnores(
    findings,
    new Map([["Dockerfile", ignores]])
  ).diagnostics.map(({ line, rule }) => `${line} ${rule}`);
};

// `\r\r\n` is what converting a file to Windows line endings twice leaves,
// and BuildKit builds it.
describe("the line ending of a Dockerfile", () => {
  const expected = scan(LINES.join("\n"));

  test("the sample has findings to compare", () => {
    expect(expected).toContain("15 docker-doctor/no-root-user");
    expect(expected).not.toContain("4 docker-doctor/no-secrets-in-env");
  });

  test.each([
    { end: "\r\n", name: "CRLF" },
    { end: "\r\r\n", name: "CRLF written twice" },
    { end: "\r\r\r\r\n", name: "four carriage returns" },
  ])("$name changes no finding", ({ end }) => {
    expect(scan(LINES.join(end))).toEqual(expected);
    expect(scan(`${LINES.join(end)}${end}`)).toEqual(expected);
  });

  test("each line may end its own way", () => {
    const ends = ["\n", "\r\n", "\r\r\n"];

    for (let shift = 0; shift < ends.length; shift += 1) {
      const content = LINES.map(
        (line, index) => `${line}${ends[(index + shift) % ends.length]}`
      ).join("");

      expect(scan(content)).toEqual(expected);
    }
  });
});
