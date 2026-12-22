import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";

const LINES = [
  "ARG BASE=node:22",
  "FROM $BASE AS build",
  "WORKDIR /app",
  "COPY . .",
  "RUN npm ci",
  "FROM $BASE",
  "COPY --from=build /app /app",
  "USER node",
  'CMD ["node", "server.js"]',
];

const CANARY = "canary7f3a9c";

const parseErrorOf = (content: string): ParseError | null => {
  try {
    parseDockerfile(content, "svc/Dockerfile");
  } catch (error) {
    if (error instanceof ParseError) {
      return error;
    }

    throw error;
  }

  return null;
};

const withLine = (index: number, line: string): string =>
  LINES.toSpliced(index, 0, line).join("\n");

// Every line of the sample with one letter of its keyword left out.
const misspelled = LINES.flatMap((line, index) => {
  const [keyword = ""] = line.split(" ", 1);

  return Array.from(keyword, (_letter, letter) => ({
    content: LINES.with(
      index,
      line.slice(0, letter) + line.slice(letter + 1)
    ).join("\n"),
    line: index + 1,
    name: `${keyword} without letter ${letter + 1} on line ${index + 1}`,
  }));
});

describe("an instruction BuildKit does not know", () => {
  test("the sample parses", () => {
    expect(parseDockerfile(LINES.join("\n"))).toHaveLength(LINES.length);
  });

  test.each(misspelled)("$name is rejected", ({ content, line }) => {
    expect(parseErrorOf(content)?.message).toContain(
      `line ${line} does not start with`
    );
  });

  test.each([
    `${CANARY}==`,
    `${CANARY} --token ${CANARY}`,
    `USER=${CANARY}`,
    `USER\u00A0${CANARY}`,
    `"USER" ${CANARY}`,
    `["${CANARY}"]`,
    `&& echo ${CANARY}`,
  ])("the message does not quote the line %s", (line) => {
    for (let index = 0; index <= LINES.length; index += 1) {
      const message = parseErrorOf(withLine(index, line))?.message;

      expect(message).toContain(`line ${index + 1} does not start with`);
      expect(message).not.toContain(CANARY);
    }
  });

  test("the first unknown line is reported", () => {
    const content = ["FROM node:22", "one", "RUN true", "two"].join("\n");

    expect(parseErrorOf(content)?.message).toContain(
      "line 2 does not start with"
    );
  });

  test("a continued unknown instruction is reported at its first line", () => {
    const content = ["FROM node:22", "RN npm ci \\", "  && true"].join("\n");

    expect(parseErrorOf(content)?.message).toContain(
      "line 2 does not start with"
    );
  });
});

describe("a file BuildKit does not read as it stands", () => {
  test.each([
    "{{ extra_steps }}",
    "{% if dev %}",
    "{# a comment #}",
    "<% if dev %>",
    "@EXTRA_STEPS@",
    "%%EXTRA_STEPS%%",
    "__EXTRA_STEPS__",
    "$EXTRA_STEPS",
  ])("a template with the line %s keeps its other instructions", (line) => {
    for (let index = 0; index <= LINES.length; index += 1) {
      const template = `${withLine(index, line)}\nnpm run build`;

      expect(parseDockerfile(template)).toHaveLength(LINES.length);
    }
  });

  test.each([
    ["devthefuture/dockerfile-x", true],
    ["docker/dockerfile", false],
    ["docker/dockerfile-upstream:master-labs", false],
    ["docker.io/docker/dockerfile:1", false],
    ["mirror.example.com:5000/docker/dockerfile:1 some options", false],
  ])(
    "with # syntax=%s an unknown instruction is kept out: %p",
    (syntax, ok) => {
      const content = `# syntax=${syntax}\n${withLine(2, "INCLUDE ./common")}`;

      expect(parseErrorOf(content) === null).toBe(ok);
    }
  );

  test("a file with no known instruction has nothing to scan", () => {
    expect(parseDockerfile("TODO: write this\nsoon\n")).toEqual([]);
  });
});
