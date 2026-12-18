import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { avoidDevDependencies } from "../src/rules/image-size";

const check = (source: string) =>
  avoidDevDependencies.check(parseDockerfile(source), "Dockerfile");

describe("avoidDevDependencies after a production reinstall", () => {
  test.each([
    "npm ci && npm run build && npm ci --omit=dev",
    "npm install && npm run build && npm install --omit=dev",
    "yarn install && yarn build && yarn install --production",
    "yarn && yarn build && yarn --production",
    "npm ci && npm run build && NODE_ENV=production npm ci",
  ])(
    "`%s` is silent because the last install drops dev dependencies",
    (run) => {
      expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(0);
    }
  );

  test.each([
    "npm ci --omit=dev && npm ci",
    "yarn install --production && yarn install",
  ])("`%s` still flags the install", (run) => {
    expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(1);
  });

  test("a reinstall in a later RUN leaves the earlier layer flagged", () => {
    const findings = check(
      "FROM node:22\nRUN npm ci && npm run build\nRUN npm ci --omit=dev\n"
    );

    expect(findings.map(({ line }) => line)).toEqual([2]);
  });
});
