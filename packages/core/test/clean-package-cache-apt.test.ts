import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { cleanPackageCache } from "../src/rules/image-size";

const messages = (run: string) =>
  cleanPackageCache
    .check(parseDockerfile(`FROM debian:12-slim\n${run}\n`), "Dockerfile")
    .map(({ message }) => message);

describe("clean-package-cache with the apt spelling", () => {
  test("reports apt install that keeps the package lists", () => {
    const reported = messages("RUN apt update && apt install -y curl");

    expect(reported).toHaveLength(1);
    expect(reported[0]).toStartWith("Running 'apt install'");
  });

  test("names apt-get when the user wrote apt-get", () => {
    expect(
      messages("RUN apt-get update && apt-get install -y curl")[0]
    ).toStartWith("Running 'apt-get install'");
  });

  test("accepts apt install that removes the package lists", () => {
    expect(
      messages(
        "RUN apt update && apt install -y curl && rm -rf /var/lib/apt/lists/*"
      )
    ).toEqual([]);
  });

  test("accepts apt install under a cache mount", () => {
    expect(
      messages(
        "RUN --mount=type=cache,target=/var/lib/apt,sharing=locked \\\n    apt update && apt install -y curl"
      )
    ).toEqual([]);
  });

  test("reads the variables of a cache mount", () => {
    const install =
      "RUN --mount=type=cache,target=$LISTS apt-get update && apt-get install -y curl";

    expect(messages(`ARG LISTS=/var/lib/apt\n${install}`)).toEqual([]);
    expect(messages(`ARG LISTS=/srv\n${install}`)).toHaveLength(1);
  });

  test("ignores other apt tools", () => {
    expect(messages("RUN apt-cache policy curl && apt list")).toEqual([]);
  });
});
