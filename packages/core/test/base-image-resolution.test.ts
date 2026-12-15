import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { noRootUser, pinImageVersion } from "../src/rules/security";

const checkPin = (dockerfile: string) =>
  pinImageVersion.check(parseDockerfile(dockerfile), "Dockerfile");

const checkRoot = (dockerfile: string) =>
  noRootUser.check(parseDockerfile(dockerfile), "Dockerfile");

describe("pin-image-version with chained build argument defaults", () => {
  test("follows a default that uses an earlier default", () => {
    const diagnostics = checkPin(
      `ARG TAG=latest\nARG BASE=node:\${TAG}\nFROM \${BASE}\n`
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].line).toBe(3);
    expect(diagnostics[0].message).toContain("'node:latest'");
  });

  test("accepts a chain that ends in a pinned tag", () => {
    expect(
      checkPin(`ARG TAG=22.11.0\nARG BASE=node:$TAG\nFROM $BASE\n`)
    ).toHaveLength(0);
  });

  test("uses the earlier value when an argument is redeclared from itself", () => {
    const diagnostics = checkPin(
      `ARG BASE=node\nARG BASE=\${BASE}:latest\nFROM \${BASE}\n`
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'node:latest'");
  });

  test("leaves a self-reference and a forward reference unresolved", () => {
    expect(checkPin(`ARG BASE=\${BASE}\nFROM \${BASE}\n`)).toHaveLength(0);
    expect(
      checkPin(`ARG BASE=node:\${TAG}\nARG TAG=latest\nFROM \${BASE}\n`)
    ).toHaveLength(0);
    expect(
      checkPin(`ARG A=\${B}\nARG B=\${A}\nFROM \${A}\nFROM \${B}\n`)
    ).toHaveLength(0);
  });
});

describe("no-root-user with a base behind a build argument", () => {
  test("accepts a hardened runtime image", () => {
    expect(
      checkRoot(`ARG BASE=dhi.io/python:3.13\nFROM \${BASE}\n`)
    ).toHaveLength(0);
  });

  test("reports a hardened dev variant, whole or by tag", () => {
    expect(
      checkRoot(`ARG BASE=dhi.io/python:3.13-dev\nFROM \${BASE}\n`)
    ).toHaveLength(1);
    expect(
      checkRoot(`ARG TAG=3.13-dev\nFROM dhi.io/python:\${TAG}\n`)
    ).toHaveLength(1);
  });

  test("inherits the user of the earlier stage it names", () => {
    const build = `ARG STAGE=app\nFROM node:22 AS app\n`;

    expect(checkRoot(`${build}USER node\nFROM \${STAGE}\n`)).toHaveLength(0);
    expect(checkRoot(`${build}FROM \${STAGE}\n`)).toHaveLength(1);
  });

  test("still reports a base that has no default", () => {
    expect(checkRoot(`ARG BASE\nFROM \${BASE}\n`)).toHaveLength(1);
  });
});
