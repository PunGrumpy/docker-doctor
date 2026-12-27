import { describe, expect, test } from "bun:test";

import { parseDockerfileDirectives } from "../src/parsers/dockerfile-directives";
import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { runDockerfileRules } from "../src/runners/dockerfile-runner";

const isReported = (lines: string): boolean => {
  const content = `# escape=\`\nFROM mcr.microsoft.com/windows/nanoserver:ltsc2022\n${lines}\n`;

  return runDockerfileRules(
    parseDockerfile(content),
    "Dockerfile",
    [],
    undefined,
    undefined,
    parseDockerfileDirectives(content)
  ).some(({ rule }) => rule === "docker-doctor/no-root-user");
};

describe("no-root-user in a Windows image", () => {
  test.each([
    "USER ContainerAdministrator",
    "USER containeradministrator",
    'USER "ContainerAdministrator"',
    'USER "User Manager\\ContainerAdministrator"',
    "ARG U=ContainerAdministrator\nUSER $U",
    "USER ContainerUser\nUSER ContainerAdministrator",
  ])("reports %p", (lines) => {
    expect(isReported(lines)).toBe(true);
  });

  test.each([
    "USER ContainerUser",
    'USER "User Manager\\ContainerUser"',
    "USER ContainerAdministrator\nUSER ContainerUser",
    "USER ContainerAdministrators",
    "USER ContainerAdministrator\\app",
    "USER NotContainerAdministrator",
  ])("accepts %p", (lines) => {
    expect(isReported(lines)).toBe(false);
  });
});
