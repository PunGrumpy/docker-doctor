import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

// The rules that read the commands of a RUN.
const SHELL_RULES = new Set([
  "docker-doctor/avoid-run-cd",
  "docker-doctor/clean-package-cache",
  "docker-doctor/combine-apt-update-install",
  "docker-doctor/use-pipefail",
]);

const findings = (from: string, lines: string[]) =>
  runDockerfileRules(
    parseDockerfile([`FROM ${from}`, ...lines, "USER app"].join("\n")),
    "Dockerfile",
    []
  ).map(({ line, rule }) => `${line} ${rule}`);

const shellFindings = (run: string, body: string[]) =>
  findings("debian:12-slim", [`RUN ${run}`, ...body, "EOF"]).filter((finding) =>
    SHELL_RULES.has(finding.slice(finding.indexOf(" ") + 1))
  );

describe("a space after <<", () => {
  test("keeps the body out of the instructions", () => {
    expect(
      findings("python:3.12-slim", [
        "RUN cat << EOF > app.py",
        "from flask import Flask",
        "EOF",
      ])
    ).not.toContain("3 docker-doctor/pin-image-version");
  });

  test("still lets the rules read a body that a shell runs", () => {
    expect(
      shellFindings("bash << EOF", [
        "apt-get update",
        "apt-get install -y curl",
      ])
    ).toEqual(["2 docker-doctor/clean-package-cache"]);
  });
});

const COMMANDS = [
  "apt-get install -y curl | tee /var/log/install.log",
  "make; cd /srv",
];

describe("a heredoc body", () => {
  test.each([
    "cat <<EOF > /etc/motd",
    "tee /etc/motd <<EOF",
    "cat <<EOF > /setup.sh && chmod +x /setup.sh",
  ])("written by RUN %s is data", (run) => {
    expect(shellFindings(run, ["#!/bin/sh", ...COMMANDS])).toEqual([]);
  });

  // BuildKit runs the body itself only when the opener is the whole command.
  // Otherwise the command after the opener reads it on stdin.
  test.each([
    "<<EOF cat > /etc/motd",
    "<<EOF tee /etc/motd",
    '<<"EOF" python3',
    "<<EOF sh -c 'cat > /etc/motd'",
    "sh -c 'cat > /etc/motd' <<EOF",
    "<<EOF bash -e -c 'cat > /etc/motd'",
  ])("read by the command in RUN %s is data", (run) => {
    expect(shellFindings(run, COMMANDS)).toEqual([]);
  });

  test.each([
    "<<EOF",
    "bash <<EOF",
    "sh -e << EOF",
    "<<EOF sh",
    "<<EOF bash -e",
    "<<EOF env sh",
    "<<EOF env -i sh",
    "<<EOF env LANG=C bash -e",
    "<<EOF exec sh",
    "<<EOF /usr/bin/env bash",
  ])("run by RUN %s is shell", (run) => {
    expect(shellFindings(run, COMMANDS).toSorted()).toEqual([
      "2 docker-doctor/avoid-run-cd",
      "2 docker-doctor/clean-package-cache",
      "2 docker-doctor/combine-apt-update-install",
      "2 docker-doctor/use-pipefail",
    ]);
  });
});

describe("an apostrophe in a heredoc comment", () => {
  test("hides no cleanup after it", () => {
    expect(
      shellFindings("<<EOF", [
        "# Don't keep the package lists in the image.",
        "apt-get update",
        "apt-get install -y --no-install-recommends curl",
        "rm -rf /var/lib/apt/lists/*",
      ])
    ).toEqual([]);
  });

  test("hides no pipe after it", () => {
    expect(
      shellFindings("<<EOF", [
        "# We're pinning nothing here",
        "curl -fsSL https://example.com/x.sh | sh",
      ])
    ).toEqual(["2 docker-doctor/use-pipefail"]);
  });
});
