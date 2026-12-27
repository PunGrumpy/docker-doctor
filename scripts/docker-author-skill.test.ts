import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  allRules,
  findRuleByName,
  isAnalyzableDockerfile,
  parseDockerfile,
  parseDockerfileDirectives,
  runDockerfileRules,
} from "../packages/core/src/index";
import type { DockerfileInstruction } from "../packages/core/src/index";

const DOCKERFILE_BLOCK = /```dockerfile\n(?<code>.*?)```/su;
const STAGE_NAME = /\sAS\s+(?<name>\S+)$/iu;
const COPY_SOURCE = /--from=(?<stage>\S+)/u;
const NPM_INSTALL = /\bnpm (?:ci|install)\b/u;
const NPM_COMMAND = /`(?<command>npm [^`]+)`/u;
const SHELL_LINE = /SHELL \[[^\]]*\]/gu;
const CODE_SPAN = /`(?<code>[^`]+)`/gu;

const skill = readFileSync(
  new URL("../skills/docker-author/SKILL.md", import.meta.url),
  "utf-8"
);

const template = DOCKERFILE_BLOCK.exec(skill)?.groups?.code ?? "";
const instructions = parseDockerfile(template);

const stageInstructions = (name: string): DockerfileInstruction[] => {
  let current: string | undefined;

  return instructions.filter(({ args, instruction }) => {
    if (instruction === "FROM") {
      current = STAGE_NAME.exec(args)?.groups?.name;
    }

    return current === name;
  });
};

test("the docker-author skill names every rule", () => {
  const missing = allRules
    .map(({ key }) => key.slice("docker-doctor/".length))
    .filter((name) => !skill.includes(`\`${name}\``));

  expect(missing).toEqual([]);
});

test("the docker-author template has no finding", () => {
  expect(isAnalyzableDockerfile(instructions)).toBe(true);
  expect(
    runDockerfileRules(
      instructions,
      "Dockerfile",
      ["Dockerfile", ".dockerignore"],
      undefined,
      undefined,
      parseDockerfileDirectives(template)
    )
  ).toEqual([]);
});

test("the docker-author template ships only production dependencies", () => {
  const copies = stageInstructions("runtime").filter(
    ({ args, instruction }) =>
      instruction === "COPY" && args.includes("node_modules")
  );

  expect(copies.length).toBeGreaterThan(0);

  for (const { args } of copies) {
    const source = COPY_SOURCE.exec(args)?.groups?.stage ?? "";

    const installs = stageInstructions(source)
      .filter(({ instruction }) => instruction === "RUN")
      .map((run) => run.args)
      .filter((command) => NPM_INSTALL.test(command));

    expect(installs.length).toBeGreaterThan(0);

    for (const install of installs) {
      expect(install).toContain("--omit=dev");
    }
  }
});

test("every SHELL line in the docker-author skill enables pipefail", () => {
  const shells = skill.match(SHELL_LINE) ?? [];

  expect(shells.length).toBeGreaterThan(0);

  for (const shell of shells) {
    const dockerfile = `FROM alpine:3.21\n${shell}\nRUN wget -qO- https://example.com | sh\n`;

    const findings = runDockerfileRules(
      parseDockerfile(dockerfile),
      "Dockerfile",
      ["Dockerfile"],
      undefined,
      undefined,
      parseDockerfileDirectives(dockerfile)
    ).filter(({ rule }) => rule === "docker-doctor/use-pipefail");

    expect(findings).toEqual([]);
  }
});

test("the docker-author skill gives Alpine a SHELL it has", () => {
  const alpineRow = skill
    .split("\n")
    .find(
      (line) =>
        line.startsWith("|") &&
        line.includes("Alpine") &&
        line.includes("SHELL [")
    );

  expect(alpineRow ?? "").toContain(
    'SHELL ["/bin/sh", "-o", "pipefail", "-c"]'
  );
});

const rowFor = (rule: string): string =>
  skill
    .split("\n")
    .find((line) => line.startsWith("|") && line.includes(`\`${rule}\``)) ?? "";

test("the docker-author skill clears a package cache the way the rule's help does", () => {
  const [advice = ""] = rowFor("clean-package-cache").split(" | ");

  const recipes = [...advice.matchAll(CODE_SPAN)].map(
    ({ groups }) => groups?.code ?? ""
  );

  expect(recipes.length).toBeGreaterThan(0);

  for (const recipe of recipes) {
    expect(findRuleByName("clean-package-cache")?.help).toContain(recipe);
  }
});

test("the docker-author skill names the flag useradd-no-log-init asks for", () => {
  expect(rowFor("useradd-no-log-init")).toContain("--no-log-init");
});

test("the docker-author skill runs nothing from this repository", () => {
  expect(skill).not.toContain("packages/docker-doctor");
});

const devDependencyFindings = (command: string): string[] =>
  runDockerfileRules(
    parseDockerfile(
      `FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN ${command}\n`
    ),
    "Dockerfile",
    ["Dockerfile"]
  )
    .map(({ rule }) => rule)
    .filter((rule) => rule === "docker-doctor/avoid-dev-dependencies");

test("the docker-author skill installs only production dependencies in the final stage", () => {
  const install = NPM_COMMAND.exec(rowFor("avoid-dev-dependencies"))?.groups
    ?.command;

  expect(devDependencyFindings("npm ci")).toHaveLength(1);
  expect(devDependencyFindings(install ?? "npm ci")).toEqual([]);
});

// Only words can hold this. No command shows whether the user asked.
test("the docker-author skill changes the config only when the user asks", () => {
  expect(skill).toContain(
    "Change the config or add an ignore comment only when the user asks"
  );
});
