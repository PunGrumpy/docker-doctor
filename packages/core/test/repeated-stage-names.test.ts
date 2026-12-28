import { expect, test } from "bun:test";

import { parseDockerfile, runDockerfileRules } from "../src/index";

const rulesOf = (...lines: string[]): string[] =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []).map(
    ({ rule }) => rule.replace("docker-doctor/", "")
  );

// A Compose `target: mid` builds the first stage of the name, so a fault in it
// counts even when the last stage builds on the second one.
test.each([
  ["avoid-dev-dependencies", "node:22", "RUN npm install"],
  ["clean-package-cache", "debian:12", "RUN apt-get install -y curl"],
  ["prefer-slim-base", "node:22", "RUN a"],
  ["minimize-layers", "debian:12", "RUN a\nRUN b\nRUN c\nRUN d\nRUN e\nRUN f"],
])("%s reads the first stage of a repeated name", (rule, base, fault) => {
  expect(
    rulesOf(
      `FROM ${base} AS b`,
      fault,
      "FROM b AS mid",
      "FROM alpine:3.20 AS b",
      "FROM b"
    )
  ).toContain(rule);
});

test("require-labels reads the first stage of a repeated name", () => {
  expect(
    rulesOf(
      "FROM alpine:3.20 AS b",
      "FROM b AS mid",
      "FROM alpine:3.20 AS b",
      "LABEL org.opencontainers.image.source=a",
      "FROM b"
    )
  ).toContain("require-labels");
});

// BuildKit takes the nearest stage above that has the name. A rule that does so
// must also know of the targets that Compose builds, or it hides the case above.
test.failing("a FROM builds on the nearest stage above with the name", () => {
  expect(
    rulesOf(
      "FROM node:22 AS build",
      "RUN npm install",
      "FROM alpine:3.20 AS build",
      "FROM build"
    )
  ).not.toContain("avoid-dev-dependencies");
});
