import { describe, expect, test } from "bun:test";

import { parseDockerfileDirectives } from "../src/parsers/dockerfile-directives";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { resolveStages } from "../src/parsers/stage-words";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { leastCpuMilliseconds } from "./cpu-time";

const check = (content: string, rule: string) =>
  runDockerfileRules(
    parseDockerfile(content),
    "Dockerfile",
    [],
    undefined,
    undefined,
    parseDockerfileDirectives(content)
  ).filter((finding) => finding.rule === `docker-doctor/${rule}`);

const isUnpinned = (content: string): boolean =>
  check(content, "pin-image-version").length > 0;

// Ways to write one base, each with the lines it needs above the FROM.
const SPELLINGS: [name: string, write: (tag: string) => string][] = [
  ["as it is", (tag) => `FROM node:${tag}`],
  ["in double quotes", (tag) => `FROM "node:${tag}"`],
  ["in single quotes", (tag) => `FROM 'node:${tag}' AS b`],
  ["with a quoted tag", (tag) => `FROM node:"${tag}"`],
  ["with an escaped letter", (tag) => `FROM no\\de:${tag}`],
  ["behind a platform", (tag) => `FROM --platform=linux/amd64 "node:${tag}"`],
  ["with an ARG", (tag) => `ARG T=${tag}\nFROM node:$T`],
  ["with a quoted variable", (tag) => `ARG T="${tag}"\nFROM "node:\${T}"`],
  ["with a fallback", (tag) => `FROM node:\${T:-${tag}}`],
  ["with a quoted fallback", (tag) => `FROM node:\${T:-"${tag}"}`],
  ["with a fallback in a fallback", (tag) => `FROM node:\${T:-\${U:-${tag}}}`],
  ["with an ARG in a fallback", (tag) => `ARG U=${tag}\nFROM node:\${T:-$U}`],
  ["behind a plus", (tag) => `ARG D=1\nFROM node:\${D:+${tag}}`],
  ["behind a bare plus", (tag) => `ARG D=\nFROM node:\${D+${tag}}`],
  ["without a prefix", (tag) => `ARG T=v-${tag}\nFROM node:\${T#v-}`],
  [
    "without the longest prefix",
    (tag) => `ARG T=a/b/${tag}\nFROM node:\${T##*/}`,
  ],
  ["without a suffix", (tag) => `ARG T=${tag}_x\nFROM node:\${T%_*}`],
  ["with a replacement", (tag) => `ARG T=x\nFROM node:\${T/x/${tag}}`],
  ["with every match replaced", (tag) => `ARG I=n_ode:${tag}_\nFROM \${I//_/}`],
  ["glued to an undeclared variable", (tag) => `FROM node:${tag}$SUFFIX`],
];

describe.each(SPELLINGS)("a base %s", (_name, write) => {
  test("is reported with the latest tag", () => {
    const content = write("latest");
    const [finding] = check(content, "pin-image-version");

    expect(finding?.message).toContain("'node:latest'");
    expect(finding?.message).toContain("uses the mutable 'latest' tag");
  });

  test("is accepted with a fixed tag", () => {
    expect(isUnpinned(write("22.2.0-slim"))).toBe(false);
  });

  test("gives its stage the same name as a plain one", () => {
    const [stage] = resolveStages(parseDockerfile(write("22-slim")));

    expect(stage.base).toBe("node:22-slim");
  });
});

describe("the message for a base", () => {
  test.each([
    [
      'FROM "node:latest"',
      "Base image 'node:latest' uses the mutable 'latest' tag. This makes builds non-deterministic.",
    ],
    [
      `ARG T=latest\nFROM "node:$T"`,
      `Base image '"node:$T"' resolves to 'node:latest' by default, which uses the mutable 'latest' tag. This makes builds non-deterministic.`,
    ],
  ])("of %p", (content, message) => {
    expect(
      check(content, "pin-image-version").map((finding) => finding.message)
    ).toEqual([message]);
  });
});

describe("a quoted base", () => {
  test("names an earlier stage", () => {
    const content = 'FROM node:22-slim AS b\nUSER node\nFROM "b"\n';

    expect(isUnpinned(content)).toBe(false);
    expect(check(content, "no-root-user")).toEqual([]);
  });

  test("of a Docker Hardened Image does not run as root", () => {
    expect(check('FROM "dhi.io/node:22"\n', "no-root-user")).toEqual([]);
  });

  test("follows the escape character of the file", () => {
    expect(isUnpinned("# escape=`\nFROM no`de:latest\n")).toBe(true);
  });
});

describe("a base that the file does not settle", () => {
  test.each([
    "ARG T\nFROM node:$T",
    "ARG T\nFROM node:latest$T",
    `ARG T\nFROM node:\${T#v}`,
    `FROM node:latest-$TARGETARCH`,
    `FROM node:\${TARGETARCH:-latest}`,
    "FROM $BASE",
    "FROM alpine:3.20\nARG T=latest\nFROM node:$T",
  ])("is not judged in %p", (content) => {
    expect(isUnpinned(content)).toBe(false);
  });
});

describe("a base with build arguments", () => {
  const content = parseDockerfile(
    `ARG T=22\nFROM node:$T AS a\nFROM node:$OTHER\nFROM node:\${TARGETARCH}`
  );

  test("takes the value that the build passes to a declared one", () => {
    const buildArgs = new Map([
      ["T", "latest"],
      ["OTHER", "latest"],
      ["TARGETARCH", "arm64"],
    ]);

    expect(
      resolveStages(content, { buildArgs }).map(({ base }) => base)
    ).toEqual(["node:latest", "node:", "node:arm64"]);
  });

  test("keeps one that is passed with an unknown value as written", () => {
    const [stage] = resolveStages(content, {
      buildArgs: new Map([["T", null]]),
    });

    expect(stage.base).toBe("node:$T");
  });
});

test("ARGs that double each other take linear time in a FROM", () => {
  const lines = Array.from(
    { length: 20_000 },
    (_line, index) => `ARG A${index + 1}=$A${index}$A${index}`
  );

  const instructions = parseDockerfile(
    `ARG A0=x\n${lines.join("\n")}\nFROM a:$A20000\n`
  );

  const BUDGET_MS = 1000;

  expect(
    leastCpuMilliseconds(() => {
      resolveStages(instructions);
    }, BUDGET_MS)
  ).toBeLessThan(BUDGET_MS);
});
