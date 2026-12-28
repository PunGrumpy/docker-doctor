import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { combineAptUpdateInstall } from "../src/rules/best-practices";

const missing = (run: string): string[] =>
  combineAptUpdateInstall
    .check(parseDockerfile(`FROM debian:12-slim\n${run}\n`), "Dockerfile")
    .map(({ message }) =>
      message.startsWith("RUN apt-get update used without")
        ? "install"
        : "update"
    );

describe("combine-apt-update-install reads the commands of a RUN", () => {
  test.each([
    ["an option with a value", "apt-get -o Acquire::Retries=3 install -y curl"],
    ["a value next to its option", "apt-get -oDebug::x=1 install -y curl"],
    ["a target release", "apt-get install -t bookworm-backports -y curl"],
    ["a release in front of the verb", "apt-get -t bookworm install -y curl"],
    ["a path", "/usr/bin/apt-get install -y curl"],
    ["sudo", "sudo -E apt-get install -y curl"],
    ["a variable in front", "$SUDO apt-get install -y curl"],
    ["a source package", "apt-get build-dep -y nginx"],
    ["an upgrade", "apt-get upgrade -y"],
    ["bash -c", 'bash -c "apt-get install -y curl"'],
    ["eval", 'eval "apt-get install -y curl"'],
    ["a variable that holds it", "I='apt-get install -y'; $I curl"],
  ])("an update and an install with %s are a pair", (_name, install) => {
    expect(missing(`RUN apt-get update && ${install}`)).toEqual([]);
  });

  test.each([
    ["apt-get install --update -y curl", []],
    ["apt-get install -yU curl", []],
    ["apt-get -U install curl && apt-get install -y git", []],
    ["apt-get install -y git && apt-get install -yU curl", ["update"]],
    ["apt-get install -y --no-upgrade curl", ["update"]],
  ])("an install can run the update itself: %s", (run, expected) => {
    expect(missing(`RUN ${run}`)).toEqual(expected);
  });

  test("and those of an exec form", () => {
    expect(missing('RUN ["apt-get", "update"]')).toEqual(["install"]);
    expect(missing('RUN ["apt-get", "install", "-y", "curl"]')).toEqual([
      "update",
    ]);
    expect(
      missing('RUN ["sh", "-c", "apt-get update && apt-get install -y curl"]')
    ).toEqual([]);
  });

  test.each([
    'RUN echo "run apt-get update first"',
    "RUN echo apt-get install -y curl",
    'RUN ["echo", "apt-get", "update"]',
    "RUN true # apt-get update",
  ])("and no command that is only printed: %s", (run) => {
    expect(missing(run)).toEqual([]);
  });

  test.each([
    ["RUN echo apt-get update | sh", "install"],
    ["RUN echo apt-get install -y curl | sh", "update"],
  ])("a command printed into a shell runs: %s", (run, partner) => {
    expect(missing(run)).toEqual([partner]);
  });

  test("the update has to come before the last install", () => {
    expect(missing("RUN apt-get install -y curl && apt-get update")).toEqual([
      "update",
    ]);
    expect(
      missing(
        "RUN apt-get install -y gnupg; apt-get update; apt-get install -y curl"
      )
    ).toEqual([]);
  });

  test("a function may run in any order", () => {
    expect(
      missing("RUN get() { apt-get install -y curl; }; apt-get update; get")
    ).toEqual([]);
  });

  test("an update that no command uses is left alone", () => {
    for (const command of ["apt-get clean", "apt-get autoremove -y"]) {
      expect(missing(`RUN apt-get update && ${command}`)).toEqual(["install"]);
    }
  });
});
