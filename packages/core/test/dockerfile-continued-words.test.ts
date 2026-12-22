import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import type { DockerfileInstruction } from "../src/types/index";

// BuildKit drops the escape character and the line break after it and puts
// nothing in their place (`trimContinuationCharacter` in
// frontend/dockerfile/parser/parser.go), so a break inside a word leaves the
// word whole.
const DIGEST = `sha256:${"a".repeat(64)}`;

const read = (content: string): string[] =>
  parseDockerfile(content).map(({ args, instruction }) =>
    `${instruction} ${args}`.trim()
  );

// This rule asks for one argument a line, so it reads the layout itself.
const LAYOUT_RULE = "docker-doctor/sort-multiline-args";

const rulesOf = (instructions: DockerfileInstruction[]): string[] =>
  runDockerfileRules(instructions, "Dockerfile", ["Dockerfile"]).flatMap(
    ({ rule }) => (rule === LAYOUT_RULE ? [] : [rule])
  );

describe("a word that continues on the next line", () => {
  test.each([
    {
      content: "FROM node:la\\\ntest",
      name: "an image tag",
      rule: "docker-doctor/pin-image-version",
    },
    {
      content: `FROM node:22@${DIGEST}\nUSER ro\\\not`,
      name: "a user",
      rule: "docker-doctor/no-root-user",
    },
    {
      content: `FROM node:22@${DIGEST}\nUSER node\nUS\\\nER root`,
      name: "a keyword",
      rule: "docker-doctor/no-root-user",
    },
    {
      content: `FROM node:22@${DIGEST}\nEN\\\nV DB_PASSWORD=fakevalue1`,
      name: "the keyword of an ENV",
      rule: "docker-doctor/no-secrets-in-env",
    },
    {
      content: `FROM node:22@${DIGEST}\nENV DB_SEC\\\n# note\n\nRET=fakevalue1`,
      name: "a key, with a comment and a blank line inside",
      rule: "docker-doctor/no-secrets-in-env",
    },
    {
      content: `FROM node:22@${DIGEST}\nADD htt\\  \nps://files.test/a.tar /a`,
      name: "a URL, with blanks after the escape",
      rule: "docker-doctor/no-add-remote",
    },
  ])("$name is read as one word", ({ content, rule }) => {
    expect(rulesOf(parseDockerfile(content))).toContain(rule);
  });

  test("a break before an indented line still separates two words", () => {
    expect(read("RUN npm\\\n  install")).toEqual(["RUN npm install"]);
    expect(read("RUN npm \\\ninstall")).toEqual(["RUN npm install"]);
  });

  test("only blanks and tabs may follow the escape character", () => {
    expect(read("RUN true \\\u00A0\nUSER root")).toEqual([
      "RUN true \\",
      "USER root",
    ]);
  });

  test("a finding sits on the line where the instruction starts", () => {
    const [, user] = parseDockerfile("FROM node:22\n\\\nUS\\\nER root");

    expect(user).toMatchObject({ args: "root", instruction: "USER", line: 3 });
  });
});

const FILES = [
  ["FROM node:latest", "ENV DB_PASSWORD=fakevalue1 LEVEL=2", "USER root"],
  [
    "ARG TAG=latest",
    "FROM --platform=linux/amd64 node:$TAG AS build",
    "WORKDIR app",
    'RUN ["npm", "install"]',
    "FROM build",
    "ADD https://files.test/a.tar /a",
    "COPY --from=busybox:latest /bin/sh /sh",
    "USER 0:0",
  ],
  [
    "FROM debian:12",
    "RUN apt-get update && apt-get install -y curl",
    "RUN --network=host curl https://files.test | sh",
    "ONBUILD ENV API_TOKEN fakevalue1",
    "HEALTHCHECK CMD curl -f http://localhost/",
    "CMD node server.js",
  ],
];

const random = (seed: number): (() => number) => {
  let state = seed;

  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;

    return state / 2_147_483_648;
  };
};

// What may stand between the escape character and the rest of the word.
const BREAKS = [
  "\\\n",
  "\\ \t\n",
  "\\\r\n",
  "\\\n# note\n",
  "\\\n\n",
  "\\\n\\\n",
];

describe("a line broken at any character", () => {
  test("reads the same instructions and gives the same findings", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const next = random(seed);

      const pick = <T>(items: readonly T[]): T =>
        items[Math.floor(next() * items.length)];

      const lines = pick(FILES);

      const broken = lines
        .map((line) =>
          line.replaceAll(/(?!^)./gu, (char) =>
            next() < 0.08 ? `${pick(BREAKS)}${char}` : char
          )
        )
        .join("\n");

      expect({ broken, read: read(broken), seed }).toEqual({
        broken,
        read: read(lines.join("\n")),
        seed,
      });
      expect({ broken, rules: rulesOf(parseDockerfile(broken)) }).toEqual({
        broken,
        rules: rulesOf(parseDockerfile(lines.join("\n"))),
      });
    }
  });
});
