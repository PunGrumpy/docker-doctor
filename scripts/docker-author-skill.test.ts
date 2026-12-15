import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  allRules,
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
