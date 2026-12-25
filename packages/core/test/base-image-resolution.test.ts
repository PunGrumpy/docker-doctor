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

describe("build argument defaults that grow past any image reference", () => {
  const latest = "FROM node:latest\n";

  test("a chain of doubling defaults leaves the rest of the file judged", () => {
    const chain = Array.from(
      { length: 40 },
      (_, index) => `ARG A${index + 1}=$A${index}$A${index}\n`
    ).join("");

    const diagnostics = checkPin(
      `ARG A0=node:latest\n${chain}FROM $A40\nFROM \${A40:-node:latest}\n${latest}`
    );

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0].line).toBe(44);
  });

  test("one line that repeats a long default leaves the rest judged", () => {
    const long = `ARG A=${"x".repeat(1_000_000)}\n`;
    const repeated = "$A".repeat(3000);

    expect(
      checkPin(`${long}ARG B=${repeated}\nFROM $B\n${latest}`)
    ).toHaveLength(1);
    expect(checkPin(`${long}FROM ${repeated}\n${latest}`)).toHaveLength(1);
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

describe("no-root-user with images that declare a non-root user", () => {
  const nonrootImages = [
    "mcr.microsoft.com/dotnet/aspnet:8.0-noble-chiseled",
    "mcr.microsoft.com/dotnet/runtime-deps:9.0-noble-chiseled-extra",
    "mcr.microsoft.com/dotnet/aspnet:9.0-azurelinux3.0-distroless",
    "mcr.microsoft.com/dotnet/runtime-deps:8.0-azurelinux3.0-distroless-extra",
    "mcr.microsoft.com/dotnet/runtime:6.0-cbl-mariner2.0-distroless",
    "nginxinc/nginx-unprivileged",
    "nginxinc/nginx-unprivileged:1.27-alpine",
    "docker.io/nginxinc/nginx-unprivileged:1.27-alpine",
  ];

  for (const image of nonrootImages) {
    test(`accepts ${image}, written out or behind an argument`, () => {
      expect(checkRoot(`FROM ${image}\n`)).toHaveLength(0);
      expect(checkRoot(`ARG BASE=${image}\nFROM \${BASE}\n`)).toHaveLength(0);
    });

    test(`reports USER root after ${image}`, () => {
      const diagnostics = checkRoot(`FROM ${image}\nUSER root\n`);

      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0].line).toBe(2);
    });
  }

  const rootImages = [
    "mcr.microsoft.com/dotnet/aspnet:8.0",
    "mcr.microsoft.com/dotnet/aspnet",
    "mcr.microsoft.com/dotnet/aspnet:9.0-azurelinux3.0",
    "registry.example.com/dotnet/aspnet:9.0-azurelinux3.0-distroless",
    "registry.example.com/dotnet/aspnet:8.0-noble-chiseled",
    "registry.example.com/nginxinc/nginx-unprivileged:1.27-alpine",
    "nginx:1.27-alpine",
  ];

  for (const image of rootImages) {
    test(`still reports ${image}`, () => {
      expect(checkRoot(`FROM ${image}\n`)).toHaveLength(1);
    });
  }
});
