import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { redactSecretLines } from "../src/rules/redact-secrets";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

// The `--verbose` code frame prints the lines `redactSecretLines` returns,
// so a value `no-secrets-in-env` reports must not survive it.
const FAKE = "not-a-real-value";

const frame = (lines: string[]): string => redactSecretLines(lines).join("\n");

describe("the code frame masks a continued legacy ENV value", () => {
  test.each([
    ["on the next line", ["ENV JWT_SECRET \\", `  ${FAKE}`]],
    [
      "split over two lines",
      ["ENV JWT_SECRET \\", "  not-a \\", "  real-value"],
    ],
    ["after a comment line", ["ENV JWT_SECRET \\", "  # note", `  ${FAKE}`]],
    ["with the key on the next line", ["ENV \\", `  JWT_SECRET ${FAKE}`]],
    [
      "under a backtick escape",
      ["# escape=`", "FROM alpine:3.21", "ENV JWT_SECRET `", `  ${FAKE}`],
    ],
  ])("%s", (_name, lines) => {
    const output = frame(lines);

    expect(output).not.toContain(FAKE);
    expect(output).not.toContain("real-value");
    expect(output).toContain("***");
    expect(redactSecretLines(lines)).toHaveLength(lines.length);
  });
});

describe("the code frame masks an ONBUILD ENV value", () => {
  test.each([
    `ONBUILD ENV JWT_SECRET ${FAKE}`,
    `onbuild env JWT_SECRET ${FAKE}`,
    `ONBUILD ENV JWT_SECRET=${FAKE}`,
  ])("%s", (line) => {
    const output = frame([line]);

    expect(output).not.toContain(FAKE);
    expect(output).toContain("***");
  });
});

describe("the code frame masks a secret word inside a quoted ENV value", () => {
  test.each([
    [
      `ENV PGCONNINFO2="host=db user=app password=${FAKE}"`,
      'ENV PGCONNINFO2="host=db user=app password=***"',
    ],
    [
      `ENV PGCONNINFO2='host=db user=app password=${FAKE}'`,
      "ENV PGCONNINFO2='host=db user=app password=***'",
    ],
  ])("%s", (line, expected) => {
    expect(redactSecretLines([line])).toEqual([expected]);
  });
});

describe("the code frame keeps a value no rule reports", () => {
  test.each([
    [["ENV NODE_ENV production"]],
    [["ENV APP_HOME \\", "  /srv/app"]],
    [["ONBUILD ENV NODE_ENV production"]],
    [['ENV PGCONNINFO2="host=db user=app sslmode=require"']],
    [["ENV JWT_SECRET $JWT_SECRET"]],
    [[`ENV JWT_SECRET \${JWT_SECRET}`]],
  ])("%j", (lines) => {
    expect(redactSecretLines(lines)).toEqual(lines);
  });

  test("keeps a variable reference on a continuation line", () => {
    expect(redactSecretLines(["ENV JWT_SECRET \\", "  $JWT_SECRET"])[1]).toBe(
      "  $JWT_SECRET"
    );
  });
});

// Each `·` is a space where the instruction may break onto the next line.
const BODIES = {
  arg: [
    `JWT_SECRET=${FAKE}`,
    `PGCONNINFO2="host=db·user=app·password=${FAKE}"`,
  ],
  env: [
    `JWT_SECRET=${FAKE}`,
    `JWT_SECRET="${FAKE}"`,
    `A=1·JWT_SECRET=${FAKE}`,
    `JWT_SECRET·${FAKE}`,
    `JWT_SECRET·x=${FAKE}`,
    `PGCONNINFO·host=db·password=${FAKE}`,
    `JAVA_OPTS·-Dpassword=${FAKE}·-Xmx512m`,
    `PGCONNINFO2="host=db·user=app·password=${FAKE}"`,
    `PGCONNINFO2='host=db·user=app·password=${FAKE}'`,
    `A=1·PGCONNINFO2="host=db·password=${FAKE}"`,
    `OPTS="a·b='c·password=${FAKE}'"`,
    `PGCONNINFO2·"host=db·password=${FAKE}"`,
  ],
} as const;

const PREFIXES = ["", "ONBUILD·", "onbuild·"] as const;

const KEYWORDS = [
  ["ENV", BODIES.env],
  ["env", BODIES.env],
  ["ARG", BODIES.arg],
] as const;

// Every way to split a template: on one line, broken at one point, and
// broken at every point.
const breakings = (template: string): string[][] => {
  const parts = template.split("·");

  const single = parts
    .slice(1)
    .map((_part, index) => [
      parts.slice(0, index + 1).join(" "),
      parts.slice(index + 1).join(" "),
    ]);

  return [[parts.join(" ")], ...single, parts];
};

interface Case {
  content: string;
  instructionLine: number;
}

interface Layout {
  continuation: "\\" | "`";
  withComment: boolean;
}

const LAYOUTS: Layout[] = [
  { continuation: "\\", withComment: false },
  { continuation: "\\", withComment: true },
  { continuation: "`", withComment: false },
  { continuation: "`", withComment: true },
];

const pieceLines = (
  piece: string,
  index: number,
  pieces: string[],
  { continuation, withComment }: Layout
): string[] => {
  const indent = index === 0 ? "" : "  ";

  if (index === pieces.length - 1) {
    return [`${indent}${piece}`];
  }

  const line = `${indent}${piece} ${continuation}`;

  return withComment ? [line, "  # note"] : [line];
};

const caseFor = (pieces: string[], layout: Layout): Case => {
  const head =
    layout.continuation === "`"
      ? ["# escape=`", "FROM alpine:3.21"]
      : ["FROM alpine:3.21"];

  const body = pieces.flatMap((piece, index) =>
    pieceLines(piece, index, pieces, layout)
  );

  return {
    content: [...head, ...body, "USER nobody", ""].join("\n"),
    instructionLine: head.length + 1,
  };
};

const CASES: Case[] = PREFIXES.flatMap((prefix) =>
  KEYWORDS.flatMap(([keyword, bodies]) =>
    bodies
      .flatMap((body) => breakings(`${prefix}${keyword}·${body}`))
      .flatMap((pieces) => LAYOUTS.map((layout) => caseFor(pieces, layout)))
  )
);

const isReported = ({ content, instructionLine }: Case): boolean =>
  runDockerfileRules(parseDockerfile(content), "Dockerfile", []).some(
    (d) =>
      d.rule === "docker-doctor/no-secrets-in-env" && d.line === instructionLine
  );

const leaks = ({ content }: Case): boolean =>
  redactSecretLines(content.split("\n")).join("\n").includes(FAKE);

describe("every ENV and ARG form no-secrets-in-env reports", () => {
  test("is reported by the rule", () => {
    const unreported = CASES.flatMap((c) => (isReported(c) ? [] : [c.content]));

    expect(CASES.length).toBeGreaterThan(500);
    expect(unreported).toEqual([]);
  });

  test("prints no reported value in the code frame", () => {
    const leaked = CASES.flatMap((c) => (leaks(c) ? [c.content] : []));

    expect(leaked).toEqual([]);
  });
});
