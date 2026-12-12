import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { useExecForm } from "../src/rules/best-practices";

const check = (lines: readonly string[]) =>
  useExecForm.check(parseDockerfile(`${lines.join("\n")}\n`), "Dockerfile");

const BASH_PIPEFAIL = 'SHELL ["/bin/bash", "-o", "pipefail", "-c"]';

describe("use-exec-form after a SHELL instruction", () => {
  test("accepts a shell-form CMD once the stage sets SHELL", () => {
    expect(
      check([
        "FROM debian:12-slim",
        BASH_PIPEFAIL,
        "CMD ./serve | tee /var/log/app.log",
      ])
    ).toHaveLength(0);
  });

  test("accepts a shell-form ENTRYPOINT once the stage sets SHELL", () => {
    expect(
      check([
        "FROM debian:12-slim",
        BASH_PIPEFAIL,
        "ENTRYPOINT ./serve | tee /var/log/app.log",
      ])
    ).toHaveLength(0);
  });

  test("reports a shell-form CMD that comes before the SHELL", () => {
    expect(
      check(["FROM debian:12-slim", "CMD ./serve", BASH_PIPEFAIL])
    ).toHaveLength(1);
  });

  test("accepts a shell-form CMD in a stage built from a stage that set SHELL", () => {
    expect(
      check([
        "FROM debian:12-slim AS base",
        BASH_PIPEFAIL,
        "FROM base",
        "CMD ./serve | tee /var/log/app.log",
      ])
    ).toHaveLength(0);
  });

  test("reports a shell-form CMD after a new base image resets the shell", () => {
    expect(
      check([
        "FROM debian:12-slim AS base",
        BASH_PIPEFAIL,
        "FROM alpine:3.20",
        "CMD ./serve",
      ])
    ).toHaveLength(1);
  });

  test("still reports a shell-form CMD when no SHELL is set", () => {
    expect(check(["FROM debian:12-slim", "CMD ./serve"])).toHaveLength(1);
  });
});
