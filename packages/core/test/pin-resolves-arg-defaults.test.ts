import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { resolveFromVariables } from "../src/parsers/image-ref";
import { preferSlimBase } from "../src/rules/image-size";
import { pinImageVersion } from "../src/rules/security";
import { cpuNow } from "./cpu-time";

const checkPin = (dockerfile: string) =>
  pinImageVersion.check(parseDockerfile(dockerfile), "Dockerfile");

describe("pin-image-version with a global build argument default", () => {
  test("reports a tag whose default is latest, naming both forms", () => {
    const diagnostics = checkPin(
      `ARG CODE_VERSION=latest\nFROM node:\${CODE_VERSION}\n`
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].line).toBe(2);
    expect(diagnostics[0].message).toContain(`'node:\${CODE_VERSION}'`);
    expect(diagnostics[0].message).toContain("'node:latest'");
  });

  test("accepts a tag whose default is pinned", () => {
    expect(checkPin("ARG TAG=22.11.0-slim\nFROM node:$TAG\n")).toHaveLength(0);
  });

  test("reports an image whose default has no tag", () => {
    const diagnostics = checkPin(`ARG BASE=node\nFROM \${BASE}\n`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'node'");
    expect(diagnostics[0].message).toContain("does not specify a tag");
  });

  test("skips an argument with no default", () => {
    expect(checkPin(`ARG TAG\nFROM node:\${TAG}\n`)).toHaveLength(0);
  });

  test("reports a variable:-word fallback of latest", () => {
    const diagnostics = checkPin(`FROM node:\${TAG:-latest}\n`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'node:latest'");
  });

  test("prefers the ARG default over the inline fallback", () => {
    const diagnostics = checkPin(`ARG TAG=latest\nFROM node:\${TAG:-22}\n`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'node:latest'");
  });

  test("ignores an ARG declared after the first FROM", () => {
    expect(
      checkPin(`FROM alpine:3.20\nARG TAG=latest\nFROM node:\${TAG}\n`)
    ).toHaveLength(0);
  });

  test("reads a quoted default", () => {
    expect(checkPin(`ARG TAG="latest"\nFROM node:\${TAG}\n`)).toHaveLength(1);
  });

  test.each([
    ["behind double quotes", `ARG NOTE="x' y" BASE=node`],
    ["in front of a quoted text", `ARG BASE=node\nARG NOTE="x BASE=python"`],
    ["in front of an escaped blank", `ARG BASE=node\nARG NOTE=x\\ BASE=python`],
  ])("reads the default %s", (_name, declarations) => {
    const [diagnostic] = checkPin(`${declarations}\nFROM $BASE\n`);

    expect(diagnostic?.message).toContain("resolves to 'node' by default");
  });

  test("accepts an earlier stage chosen through a default", () => {
    expect(
      checkPin(
        `ARG TARGET=prod\nFROM node:22.11.0-slim AS prod\nFROM \${TARGET} AS final\n`
      )
    ).toHaveLength(0);
  });

  test("reports a default that names a stage declared later", () => {
    const diagnostics = checkPin(
      `ARG TARGET=prod\nFROM \${TARGET} AS final\nFROM node:22.11.0-slim AS prod\n`
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].line).toBe(2);
  });

  test("reports a variable-word fallback written without a colon", () => {
    const diagnostics = checkPin(`FROM node:\${TAG-latest}\n`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'node:latest'");
  });

  test("uses the :- fallback when the default is empty", () => {
    const diagnostics = checkPin(`ARG TAG=\nFROM node:\${TAG:-latest}\n`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain("'node:latest'");
  });

  test("skips an empty default that the - form keeps, leaving no tag to judge", () => {
    expect(checkPin(`ARG TAG=\nFROM node:\${TAG-latest}\n`)).toHaveLength(0);
  });

  test("skips an empty default that leaves no digest to judge", () => {
    expect(checkPin(`FROM redis@\${D:-}\n`)).toHaveLength(0);
  });

  test("still reports a literal reference that ends in a colon", () => {
    const diagnostics = checkPin("FROM redis:\n");

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain(
      "Base image 'redis:' does not specify a tag."
    );
  });

  test("leaves a platform argument that BuildKit always sets unresolved", () => {
    expect(checkPin(`FROM acme/base-\${TARGETARCH:-amd64}\n`)).toHaveLength(0);
  });

  test("falls back on a platform variant argument, which amd64 leaves empty", () => {
    const diagnostics = checkPin(`FROM node:\${TARGETVARIANT:-latest}\n`);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].message).toContain(
      "resolves to 'node:latest' by default"
    );
  });

  test("resolves a long run of unclosed references in linear time", () => {
    const UNCLOSED_REFERENCES = 40_000;
    const BUDGET_MS = 1000;
    const base = "${a-".repeat(UNCLOSED_REFERENCES);
    const startedAt = cpuNow();

    expect(resolveFromVariables(base, new Map())).toBe(base);
    expect(cpuNow() - startedAt).toBeLessThan(BUDGET_MS);
  });

  test("reads several defaults on one ARG line", () => {
    expect(checkPin(`ARG A=1 B=latest\nFROM node:\${B}\n`)).toHaveLength(1);
  });
});

describe("prefer-slim-base with a global build argument default", () => {
  test("judges the resolved base like the literal one", () => {
    const literal = preferSlimBase.check(
      parseDockerfile("FROM node:22\n"),
      "Dockerfile"
    );

    const resolved = preferSlimBase.check(
      parseDockerfile(`ARG VERSION=22\nFROM node:\${VERSION}\n`),
      "Dockerfile"
    );

    expect(literal.length).toBeGreaterThan(0);
    expect(resolved).toHaveLength(literal.length);
    expect(resolved[0].message).toContain(`'node:\${VERSION}'`);
    expect(resolved[0].message).toContain("resolves to 'node:22' by default");
  });

  test("falls back on the build platform variant too", () => {
    expect(checkPin(`FROM node:\${BUILDVARIANT:-latest}\n`)).toHaveLength(1);
  });

  test("keeps the empty variant in the - form, leaving no tag to judge", () => {
    expect(checkPin(`FROM node:\${TARGETVARIANT-latest}\n`)).toHaveLength(0);
  });

  test("uses a variant default the file declares", () => {
    expect(
      checkPin(`ARG TARGETVARIANT=v7\nFROM node:\${TARGETVARIANT:-latest}\n`)
    ).toHaveLength(0);

    expect(
      checkPin(`ARG TARGETVARIANT=latest\nFROM node:\${TARGETVARIANT}\n`)
    ).toHaveLength(1);
  });

  test("skips a default that leaves an empty path segment", () => {
    expect(checkPin(`FROM \${REGISTRY:-}/node\n`)).toHaveLength(0);
  });

  test("skips a tagged base whose default leaves the digest empty", () => {
    expect(
      preferSlimBase.check(
        parseDockerfile(`FROM redis:7@\${D:-}\n`),
        "Dockerfile"
      )
    ).toHaveLength(0);
  });

  test("skips a base whose default leaves the image name empty", () => {
    expect(
      preferSlimBase.check(parseDockerfile(`FROM \${IMG:-}:7\n`), "Dockerfile")
    ).toHaveLength(0);
  });

  test("skips a base whose argument has no default", () => {
    expect(
      preferSlimBase.check(
        parseDockerfile(`ARG VERSION\nFROM node:\${VERSION}\n`),
        "Dockerfile"
      )
    ).toHaveLength(0);
  });
});
