import { expect, test } from "bun:test";

import { parseDockerfile, runDockerfileRules } from "../src/index";
import { collectStages } from "../src/parsers/build-stages";
import { resolveStages } from "../src/parsers/stage-words";
import { createRandom } from "./random";

const RULE = "docker-doctor/avoid-dev-dependencies";

const installs = (...lines: string[]): boolean =>
  runDockerfileRules(parseDockerfile(lines.join("\n")), "Dockerfile", []).some(
    ({ rule }) => rule === RULE
  );

test("a FROM builds on the nearest stage above that has the name", () => {
  const node = ["FROM node:22 AS build", "RUN npm install"];
  const files = ["FROM alpine:3.20 AS build", "COPY . ."];

  expect(installs(...node, ...files, "FROM build")).toBe(false);
  expect(installs(...files, ...node, "FROM build")).toBe(true);
});

const SEED = 20_261_228;
const FILES = 300;
const NAMES = ["a", "B", "c", `\${X}`, `$X`, "`c", `"b"`];

test("every reader of the stages finds the same parent for each", () => {
  const random = createRandom(SEED);
  const pick = () => NAMES[Math.floor(random() * NAMES.length)];

  for (let file = 0; file < FILES; file += 1) {
    const lines = Array.from(
      { length: 6 },
      () => `FROM ${pick()} AS ${pick()}`
    );

    const instructions = parseDockerfile(["ARG X=a", ...lines].join("\n"));

    const options = {
      buildArgs: new Map([["X", random() < 0.5 ? "c" : null]]),
      escapeCharacter: random() < 0.5 ? "`" : undefined,
    };

    const split = collectStages(instructions, options);
    const run = resolveStages(instructions, options);

    expect(split.map(({ parent }) => parent)).toEqual(
      run.map(({ parent }) => (parent === undefined ? -1 : run.indexOf(parent)))
    );
  }
});
