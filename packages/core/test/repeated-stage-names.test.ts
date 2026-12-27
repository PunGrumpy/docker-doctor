import { expect, test } from "bun:test";

import { parseDockerfile, runDockerfileRules } from "../src/index";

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
