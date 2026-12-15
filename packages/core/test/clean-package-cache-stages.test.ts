import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { cleanPackageCache } from "../src/rules/image-size";

const APT_INSTALL = "RUN apt-get update && apt-get install -y gcc";
const APK_INSTALL = "RUN apk add build-base";

const reportedLines = (lines: string[]): (number | undefined)[] =>
  cleanPackageCache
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
