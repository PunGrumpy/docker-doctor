import { describe, expect, test } from "bun:test";

import { parseDockerfileDirectives } from "../src/parsers/dockerfile-directives";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const messages = (content: string): string[] =>
  runDockerfileRules(
    parseDockerfile(content),
    "Dockerfile",
    [],
    undefined,
    undefined,
    parseDockerfileDirectives(content)
  )
    .filter(({ rule }) => rule === "docker-doctor/no-add-remote")
    .map(({ line, message }) => `${line} ${message}`);

const isReported = (content: string): boolean => messages(content).length > 0;

const REMOTE = ["https://example.com/a.tgz", "http://example.com/a"];
const LOCAL = ["a.tgz", "./https/a", "src/"];

// Ways to give ADD one source, each with the lines it needs above it.
const SPELLINGS: [name: string, write: (source: string) => string][] = [
  ["as it is", (source) => `ADD ${source} /d/`],
  ["in double quotes", (source) => `ADD "${source}" /d/`],
  [
    "quoted in part",
    (source) => `ADD ${source.slice(0, 2)}'${source.slice(2)}' /d/`,
  ],
  ["with an escaped letter", (source) => `ADD \\${source} /d/`],
  ["in a JSON array", (source) => `ADD ["${source}", "/d/"]`],
  ["after another source", (source) => `ADD b.txt ${source} /d/`],
  ["in an ARG", (source) => `ARG U=${source}\nADD $U /d/`],
  ["in an ENV", (source) => `ENV U=${source}\nADD \${U} /d/`],
  [
    "in an ENV without an equals sign",
    (source) => `ENV U ${source}\nADD $U /d/`,
  ],
  ["in an ENV over an ARG", (source) => `ARG U=b\nENV U=${source}\nADD $U /d/`],
  [
    "in an ARG that JSON names",
    (source) => `ARG U=${source}\nADD ["$U", "/d/"]`,
  ],
  ["in a chain", (source) => `ARG A=${source}\nENV B=$A\nADD $B /d/`],
  ["in a fallback", (source) => `ADD \${U:-${source}} /d/`],
  ["behind a plus", (source) => `ENV D=1\nADD \${D:+${source}} /d/`],
  ["after an empty variable", (source) => `ARG X=\nADD \${X}${source} /d/`],
];

// Ways to bring the variables into the stage of the ADD.
const STAGES: [name: string, build: (lines: string) => string][] = [
  ["in one stage", (lines) => `FROM alpine:3.20\n${lines}\n`],
  [
    "with variables from a parent stage",
    (text) => {
      const lines = text.split("\n");
      const above = lines.slice(0, -1).join("\n");

      return `FROM alpine:3.20 AS b\n${above}\nFROM b AS c\nFROM c\n${lines.at(-1)}\n`;
    },
  ],
];

describe.each(STAGES)("no-add-remote %s", (_place, build) => {
  describe.each(SPELLINGS)("with a source %s", (_name, write) => {
    test("reports a URL, however it is written", () => {
      expect(REMOTE.filter((url) => !isReported(build(write(url))))).toEqual(
        []
      );
    });

    test("accepts a path, and a URL with a checksum", () => {
      const checked = REMOTE.map((url) =>
        write(url).replace("ADD ", "ADD --checksum=sha256:abc ")
      );

      const reported = [...LOCAL.map(write), ...checked].filter((lines) =>
        isReported(build(lines))
      );

      expect(reported).toEqual([]);
    });
  });
});

describe("no-add-remote with a variable in --checksum", () => {
  const add = "ADD --checksum=$SUM https://example.com/a /d/";

  test.each([
    `FROM a:1\nARG SUM=\n${add}`,
    `FROM a:1\nENV SUM=""\n${add}`,
    `ARG SUM=sha256:abc\nFROM a:1\n${add}`,
    `FROM a:1 AS b\nARG SUM=sha256:abc\nFROM a:1\n${add}`,
  ])("reports %p, where BuildKit checks nothing", (content) => {
    expect(messages(content)).toEqual([
      `${content.split("\n").length} ADD instruction downloads 'https://example.com/a' with an empty --checksum, so nothing verifies its content.`,
    ]);
  });

  test.each([
    `FROM a:1\n${add}`,
    `FROM a:1\nARG SUM\n${add}`,
    `FROM a:1\nARG SUM=sha256:abc\n${add}`,
    `FROM a:1\nENV SUM=sha256:abc\n${add}`,
    `ARG SUM=sha256:abc\nFROM a:1\nARG SUM\n${add}`,
    `FROM a:1 AS b\nARG SUM=sha256:abc\nFROM b\n${add}`,
  ])("accepts %p", (content) => {
    expect(messages(content)).toEqual([]);
  });
});

describe("no-add-remote with a source that no build settles", () => {
  test.each([
    "FROM a:1\nARG URL\nADD $URL /d/",
    "FROM a:1\nADD $URL /d/",
    "ARG URL=https://example.com/a\nFROM a:1\nADD $URL /d/",
    "FROM a:1\nADD $URL /d/\nARG URL=https://example.com/a",
    "FROM a:1\nARG URL=https://example.com/a\nENV URL=a.tgz\nADD $URL /d/",
    "FROM a:1\nARG SUM=main\nADD https://example.com/a.git?checksum=$SUM /d/",
    `FROM a:1\nARG HOST\nARG URL=https://HOST/a\nADD \${URL/HOST/$HOST} /d/`,
  ])("accepts %p", (content) => {
    expect(messages(content)).toEqual([]);
  });

  test("follows the escape character of the file", () => {
    expect(
      isReported("# escape=`\nFROM a:1\nADD `https://example.com/a C:\\d\\\n")
    ).toBe(true);
  });
});
