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

describe("avoidDevDependencies in a heredoc RUN", () => {
  test("a shell heredoc that runs npm ci is flagged", () => {
    expect(
      check("FROM node:22\nRUN <<EOF\nset -e\nnpm ci\nnpm run build\nEOF\n")
    ).toHaveLength(1);
  });

  test("an export on an earlier body line reaches the install", () => {
    expect(
      check(
        "FROM node:22\nRUN <<EOF\nexport NODE_ENV=production\nnpm ci\nEOF\n"
      )
    ).toHaveLength(0);
  });

  test("a production reinstall on a later body line clears the install", () => {
    expect(
      check(
        "FROM node:22\nRUN <<EOF\nnpm ci\nnpm run build\nnpm ci --omit=dev\nEOF\n"
      )
    ).toHaveLength(0);
  });

  test("a heredoc that cat writes to a file is data", () => {
    expect(
      check("FROM node:22\nRUN cat <<EOF > notes.txt\nnpm ci\nEOF\n")
    ).toHaveLength(0);
  });

  test("a heredoc whose command follows the opener is data for cat", () => {
    expect(
      check("FROM node:22\nRUN <<EOF cat > notes.txt\nnpm ci\nEOF\n")
    ).toHaveLength(0);
  });

  test.each(["sh", "bash -e"])(
    "a heredoc that `%s` after the opener reads is a script",
    (shell) => {
      expect(
        check(`FROM node:22\nRUN <<EOF ${shell}\nnpm ci\nEOF\n`)
      ).toHaveLength(1);
    }
  );
});
