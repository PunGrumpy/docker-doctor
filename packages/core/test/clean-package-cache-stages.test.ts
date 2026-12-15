import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import {
  avoidDevDependencies,
  cleanPackageCache,
  preferSlimBase,
} from "../src/rules/image-size";
import type { DockerfileRule } from "../src/types/index";

const APT_INSTALL = "RUN apt-get update && apt-get install -y gcc";
const APK_INSTALL = "RUN apk add build-base";

const reportedLines = (
  lines: string[],
  rule: DockerfileRule = cleanPackageCache
): (number | undefined)[] =>
  rule
    .check(parseDockerfile(lines.join("\n")), "Dockerfile")
    .map(({ line }) => line);

test.each([APT_INSTALL, APK_INSTALL])(
  "a discarded stage is not reported: %s",
  (install) => {
    expect(
      reportedLines([
        "FROM debian:12-slim AS build",
        install,
        "FROM debian:12-slim",
        "COPY --from=build /app /app",
      ])
    ).toEqual([]);
  }
);

test("only the final stage is reported when both stages install", () => {
  expect(
    reportedLines([
      "FROM debian:12-slim AS build",
      APT_INSTALL,
      "FROM debian:12-slim",
      APT_INSTALL,
      "COPY --from=build /app /app",
    ])
  ).toEqual([4]);
});

test("a parent stage of the final stage is reported, in file order", () => {
  expect(
    reportedLines([
      "FROM debian:12-slim AS base",
      APT_INSTALL,
      "FROM base AS build",
      APT_INSTALL,
      "FROM base",
      APT_INSTALL,
    ])
  ).toEqual([2, 6]);
});

test.each([APT_INSTALL, APK_INSTALL])(
  "a single-stage file is reported: %s",
  (install) => {
    expect(reportedLines(["FROM debian:12-slim", install])).toEqual([2]);
  }
);

// Docker resolves the variable before it looks for a stage of that name.
const PARENT_CHOSEN_BY_ARG = [
  "ARG PARENT=Base",
  "FROM node:22 AS base",
  `${APT_INSTALL} && npm ci`,
  "FROM node:22 AS build",
  `${APT_INSTALL} && npm ci`,
  "FROM $PARENT",
];

test.each([cleanPackageCache, avoidDevDependencies])(
  "$key reports a parent stage that an ARG chooses",
  (rule) => {
    expect(reportedLines(PARENT_CHOSEN_BY_ARG, rule)).toEqual([3]);
  }
);

test("prefer-slim-base reports a parent stage that an ARG chooses", () => {
  expect(reportedLines(PARENT_CHOSEN_BY_ARG, preferSlimBase)).toEqual([2]);
});

test("a stage inherits NODE_ENV from a parent that an ARG chooses", () => {
  expect(
    reportedLines(
      [
        "ARG PARENT=base",
        "FROM node:22-slim AS base",
        "ENV NODE_ENV=production",
        "FROM $PARENT",
        "RUN npm ci",
      ],
      avoidDevDependencies
    )
  ).toEqual([]);
});
