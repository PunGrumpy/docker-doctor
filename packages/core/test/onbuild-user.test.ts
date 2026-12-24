import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { resolveStages } from "../src/parsers/stage-words";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";
import { leastCpuMilliseconds } from "./cpu-time";

const linesOf = (rule: string, content: string) =>
  runDockerfileRules(parseDockerfile(content), "Dockerfile", [])
    .filter((finding) => finding.rule === `docker-doctor/${rule}`)
    .map(({ line }) => line);

describe("no-root-user with an ONBUILD trigger that a child stage runs", () => {
  test.each([
    ["FROM a:1 AS b\nUSER app\nONBUILD USER root\nFROM b", 3],
    ["ARG U=app\nFROM a:1 AS b\nUSER app\nONBUILD USER $U\nFROM b", 4],
    ["FROM a:1 AS b\nUSER app\nARG U=0\nONBUILD USER $U\nFROM b", 4],
    ["FROM a:1 AS b\nONBUILD ARG U=root\nFROM b\nUSER $U", 4],
    ["FROM a:1 AS b\nONBUILD ENV U=root\nONBUILD USER $U\nFROM b", 3],
    ["FROM a:1 AS b\nONBUILD USER app\nONBUILD USER 0\nFROM b\nRUN x", 3],
    ["FROM a:1 AS b\nONBUILD USER app\nFROM b\nUSER root", 4],
    ["FROM a:1 AS b\nUSER app\nONBUILD USER root\nFROM b AS c\nFROM c", 5],
    [
      "FROM a:1 AS b\nUSER root\nONBUILD USER app\nFROM b AS c\nUSER 0\nFROM c",
      6,
    ],
  ])("reports %p", (content, line) => {
    expect(linesOf("no-root-user", content)).toEqual([line]);
  });

  test.each([
    "FROM a:1 AS b\nONBUILD USER app\nFROM b",
    "FROM a:1 AS b\nUSER root\nONBUILD USER app\nFROM b",
    "FROM a:1 AS b\nUSER root\nONBUILD USER app\nFROM b AS c\nFROM c",
    "FROM a:1 AS b\nONBUILD USER root\nFROM b\nUSER app",
    "FROM a:1 AS b\nONBUILD ARG U=app\nFROM b\nUSER $U",
    "FROM a:1 AS b\nARG U=root\nONBUILD ENV U=app\nONBUILD USER $U\nFROM b",
    "FROM a:1 AS b\nUSER app\nONBUILD USER root",
    "FROM a:1 AS b\nUSER app\nONBUILD USER root\nFROM b AS c\nUSER app\nFROM c",
    "FROM a:1 AS b\nONBUILD USER root\nFROM a:1\nUSER app",
  ])("accepts %p", (content) => {
    expect(linesOf("no-root-user", content)).toEqual([]);
  });

  test("still reports a stage that only stores the trigger", () => {
    expect(linesOf("no-root-user", "FROM a:1\nONBUILD USER app")).toEqual([1]);
  });
});

test("an ENV trigger gives a child stage the URL of its ADD", () => {
  expect(
    linesOf(
      "no-add-remote",
      "FROM a:1 AS b\nONBUILD ENV U=https://example.com/a\nFROM b\nADD $U /d/"
    )
  ).toEqual([4]);
});

test("many stages on one with many triggers take linear time", () => {
  const COUNT = 20_000;
  const BUDGET_MS = 1500;

  const instructions = parseDockerfile(
    `FROM a:1 AS b\n${"ONBUILD USER app\n".repeat(COUNT)}${"FROM b\n".repeat(COUNT)}`
  );

  expect(
    leastCpuMilliseconds(() => {
      resolveStages(instructions);
    }, BUDGET_MS)
  ).toBeLessThan(BUDGET_MS);
});
