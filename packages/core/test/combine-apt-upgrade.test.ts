import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { combineAptUpdateInstall } from "../src/rules/best-practices";

const check = (...runs: string[]) =>
  combineAptUpdateInstall.check(
    parseDockerfile(`FROM ubuntu:24.04\n${runs.join("\n")}\n`),
    "Dockerfile"
  );

describe("combine-apt-update-install with an upgrade", () => {
  test.each([
    "apt-get upgrade -y",
    "apt-get -y dist-upgrade",
    "apt-get full-upgrade -y",
    "apt upgrade -y",
    "apt dist-upgrade -y",
    "apt full-upgrade -y",
  ])("accepts apt-get update followed by %s", (upgrade) => {
    expect(
      check(`RUN apt-get update && ${upgrade} && rm -rf /var/lib/apt/lists/*`)
    ).toEqual([]);
  });

  test("still reports apt-get update alone", () => {
    expect(check("RUN apt-get update")).toHaveLength(1);
  });

  test("does not read a longer word as an upgrade", () => {
    expect(check("RUN apt-get update && apt upgrade-notifier")).toHaveLength(1);
  });

  test("still reports an install in the next RUN", () => {
    const reported = check(
      "RUN apt-get update && apt-get upgrade -y",
      "RUN apt-get install -y curl"
    );

    expect(reported.map(({ line }) => line)).toEqual([3]);
    expect(reported[0]?.message).toStartWith("RUN apt-get install used");
  });
});
