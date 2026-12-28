import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { orderLayers, useMultiStage } from "../src/rules/performance";

const linesOf = (rule: typeof orderLayers, lines: readonly string[]) =>
  rule
    .check(parseDockerfile(lines.join("\n")), "Dockerfile")
    .map(({ line }) => line);

const COPY = "COPY . .";
const INSTALL = "RUN echo #1 && npm ci";
const BUILD = "RUN echo #1 && cargo build --release";
const SERVERCORE = "mcr.microsoft.com/windows/servercore:ltsc2022";

const isRead = (above: readonly string[]): boolean[] => [
  linesOf(orderLayers, [...above, COPY, INSTALL]).length > 0,
  linesOf(useMultiStage, [...above, BUILD]).length > 0,
];

const installs = (...lines: string[]) =>
  linesOf(orderLayers, [...lines, COPY, INSTALL]);

describe("a # starts no comment in cmd", () => {
  test("on a Windows image", () => {
    expect(linesOf(orderLayers, [`FROM ${SERVERCORE}`, COPY, INSTALL])).toEqual(
      [3]
    );
    expect(linesOf(useMultiStage, [`FROM ${SERVERCORE}`, BUILD])).toEqual([1]);
  });

  test.each([
    SERVERCORE,
    "mcr.microsoft.com/windows:1909",
    "mcr.microsoft.com/windows/nanoserver:1809",
    "MCR.microsoft.com/Windows/NanoServer:1809",
    "registry.example.com/base/nanoserver:1",
    "registry.example.com/base/servercore@sha256:abc",
    "golang:1.24-windowsservercore-ltsc2022",
    "mcr.microsoft.com/dotnet/sdk:8.0-nanoserver-1809",
    "mcr.microsoft.com/powershell:lts-nanoserver-ltsc2022",
    "mcr.microsoft.com/powershell:7.4-ltsc2022",
    "mcr.microsoft.com/dotnet/framework/sdk:4.8",
    "winamd64/golang:1.24",
    "--platform=windows/amd64 registry.example.com/app:1",
  ])("FROM %s", (image) => {
    expect(isRead([`FROM ${image}`])).toEqual([true, true]);
  });

  test.each([
    "node:22",
    "mcr.microsoft.com/powershell:7.4-debian-12",
    "mcr.microsoft.com/dotnet/sdk:8.0",
    "--platform=linux/amd64 node:22",
    "node:22 AS windows",
  ])("FROM %s has a POSIX shell", (image) => {
    expect(isRead([`FROM ${image}`])).toEqual([false, false]);
  });

  test("on a base that an ARG names", () => {
    expect(isRead([`ARG BASE=${SERVERCORE}`, `FROM \${BASE}`])).toEqual([
      true,
      true,
    ]);
  });

  test("whatever POSIX shell the image adds", () => {
    expect(isRead([`FROM ${SERVERCORE}`, 'SHELL ["bash", "-c"]'])).toEqual([
      true,
      true,
    ]);
  });
});

describe("a # starts no comment under a SHELL that is not POSIX", () => {
  test.each([
    '["cmd", "/S", "/C"]',
    '["CMD.EXE", "/C"]',
    String.raw`["C:\\Windows\\System32\\cmd.exe", "/C"]`,
    '["powershell", "-Command"]',
    '["PowerShell.exe", "-Command"]',
    String.raw`["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-Command"]`,
    '["pwsh", "-Command"]',
    '["/usr/bin/pwsh", "-Command"]',
    '["pwsh.exe", "-Command"]',
    '["python3", "-c"]',
    "cmd /C",
  ])("SHELL %s", (shell) => {
    expect(isRead(["FROM node:22", `SHELL ${shell}`])).toEqual([true, true]);
  });

  test.each(["sh", "/bin/sh", "/bin/bash", "dash", "/bin/ash", "/usr/bin/zsh"])(
    "SHELL %s is POSIX",
    (shell) => {
      expect(
        isRead([
          "FROM node:22",
          'SHELL ["pwsh", "-Command"]',
          `SHELL ["${shell}", "-c"]`,
        ])
      ).toEqual([false, false]);
    }
  );

  test("only behind it", () => {
    expect(
      linesOf(orderLayers, [
        "FROM node:22",
        COPY,
        INSTALL,
        'SHELL ["pwsh", "-Command"]',
        INSTALL,
      ])
    ).toEqual([5]);
  });

  test("a block comment of PowerShell ends in front of the install", () => {
    expect(
      linesOf(orderLayers, [
        "FROM node:22",
        'SHELL ["pwsh", "-Command"]',
        COPY,
        "RUN <# locked #> npm ci",
      ])
    ).toEqual([4]);
    expect(
      linesOf(useMultiStage, [
        "FROM node:22",
        'SHELL ["pwsh", "-Command"]',
        "RUN <# locked #> cargo build",
      ])
    ).toEqual([1]);
  });
});

test("a backtick as the escape character says that the file is for Windows", () => {
  expect(isRead(["# escape=`", "FROM registry.example.com/app:1"])).toEqual([
    true,
    true,
  ]);
  expect(isRead(["# escape=\\", "FROM registry.example.com/app:1"])).toEqual([
    false,
    false,
  ]);
});

describe("a stage has the shell of the stage it builds on", () => {
  test("a Windows image two stages below", () => {
    expect(
      installs(`FROM ${SERVERCORE} AS Base`, "FROM base AS deps", "FROM deps")
    ).toEqual([5]);
  });

  test("the SHELL at the end of the stage", () => {
    expect(
      installs("FROM node:22 AS base", 'SHELL ["pwsh", "-c"]', "FROM base")
    ).toEqual([5]);
    expect(
      installs(
        "FROM node:22 AS base",
        'SHELL ["pwsh", "-c"]',
        'SHELL ["sh", "-c"]',
        "FROM base"
      )
    ).toEqual([]);
  });

  test("the SHELL that a stage sets for those on it", () => {
    expect(
      installs(
        "FROM node:22 AS base",
        'ONBUILD SHELL ["pwsh", "-c"]',
        "FROM base"
      )
    ).toEqual([5]);
  });

  test("another stage changes nothing", () => {
    expect(installs(`FROM ${SERVERCORE} AS win`, "FROM node:22")).toEqual([]);
  });

  // BuildKit builds on the nearest one, and the rules read the first.
  test.each([
    [SERVERCORE, "node:22"],
    ["node:22", SERVERCORE],
  ])("one of two stages with a name: %s, %s", (first, second) => {
    expect(
      installs(`FROM ${first} AS base`, `FROM ${second} AS base`, "FROM base")
    ).toEqual([5]);
  });
});
