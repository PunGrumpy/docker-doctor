import { expect, test } from "bun:test";

import {
  DOCKERFILE_AFTER,
  DOCKERFILE_BEFORE,
  FINDING_CATEGORY,
  SCORE_AFTER,
  SCORE_BEFORE,
  SHOWN_FINDING,
  WARNING_COUNT,
} from "../apps/web/components/sections/terminal-demo-data";
import {
  calculateScore,
  parseDockerfile,
  runDockerfileRules,
} from "../packages/core/src/index";

const scan = (lines: readonly string[]) => {
  const diagnostics = runDockerfileRules(
    parseDockerfile(lines.join("\n")),
    "Dockerfile",
    ["Dockerfile", ".dockerignore"]
  );

  return { diagnostics, score: calculateScore(diagnostics, 1).score };
};

test("the homepage demo shows the real findings and score of its first file", () => {
  const { diagnostics, score } = scan(DOCKERFILE_BEFORE);

  expect(diagnostics.map(({ rule }) => rule).toSorted()).toEqual([
    "docker-doctor/no-root-user",
    "docker-doctor/pin-image-version",
  ]);
  expect(diagnostics).toHaveLength(WARNING_COUNT);

  for (const diagnostic of diagnostics) {
    expect(diagnostic).toMatchObject({
      category: FINDING_CATEGORY,
      severity: "warning",
    });
  }

  expect(
    diagnostics.find(({ rule }) => rule === SHOWN_FINDING.rule)
  ).toMatchObject(SHOWN_FINDING);
  expect(score).toBe(SCORE_BEFORE);
});

test("the homepage demo's fixed file has no finding", () => {
  const { diagnostics, score } = scan(DOCKERFILE_AFTER);

  expect(diagnostics).toEqual([]);
  expect(score).toBe(SCORE_AFTER);
});
