import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { combineAptUpdateInstall } from "../src/rules/best-practices";
import { readPackageCommand } from "../src/rules/package-managers";

const check = (run: string) =>
  combineAptUpdateInstall.check(
    parseDockerfile(`FROM ubuntu:24.04\n${run}\n`),
    "Dockerfile"
  );

describe("combine-apt-update-install with the apt spelling", () => {
  test("accepts the build cache docs example", () => {
    expect(
      check(
        "RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \\\n    --mount=type=cache,target=/var/lib/apt,sharing=locked \\\n    apt update && apt-get --no-install-recommends install -y gcc"
      )
    ).toHaveLength(0);
  });

  test("accepts apt-get update followed by apt install", () => {
    expect(check("RUN apt-get update && apt install -y gcc")).toHaveLength(0);
  });

  test("accepts apt update followed by apt-get install", () => {
    expect(check("RUN apt update && apt-get install -y gcc")).toHaveLength(0);
  });

  test("still reports apt-get install without any update", () => {
    expect(check("RUN apt-get install -y gcc")).toHaveLength(1);
  });

  test("still reports apt-get update without any install", () => {
    expect(check("RUN apt-get update")).toHaveLength(1);
  });

  test("still reports apt-get install next to apt-cache or apt-key", () => {
    expect(
      check("RUN apt-cache update && apt-get install -y gcc")
    ).toHaveLength(1);
    expect(check("RUN apt-key update; apt-get install -y gcc")).toHaveLength(1);
  });

  test("does not read apt update-notifier as an update step", () => {
    expect(check("RUN apt-get install -y apt update-notifier")).toHaveLength(1);
  });

  test("does not read apt install-something as an install step", () => {
    expect(check("RUN apt-get update && apt install-something")).toHaveLength(
      1
    );
  });

  test("stays silent for a bare apt install or apt update", () => {
    expect(check("RUN apt install -y gcc")).toHaveLength(0);
    expect(check("RUN apt update")).toHaveLength(0);
  });
});

const APT_COMMANDS: [string, string | undefined][] = [
  ["apt -y install gcc", "apt install"],
  ["apt-get --no-install-recommends install gcc", "apt-get install"],
  ["/usr/bin/apt-get -qq update", "apt-get update"],
  [
    "$SUDO apt-get -o Dpkg::Use-Pty=0 -t bookworm install gcc",
    "apt-get install",
  ],
  ["retry 3 apt update", "apt update"],
  ["apt-cache install gcc", undefined],
  ["my-apt update", undefined],
  ["aptitude install gcc", undefined],
  ["echo apt-get update", undefined],
  ["apt-get", undefined],
];

describe("the command of a package manager", () => {
  test.each(APT_COMMANDS)("%s", (text, expected) => {
    const read = readPackageCommand(text.split(" "));

    expect(read && `${read.manager} ${read.verb}`).toBe(expected);
  });
});
