import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { avoidDevDependencies } from "../src/rules/image-size";
import { cpuNow } from "./cpu-time";

const check = (source: string) =>
  avoidDevDependencies.check(parseDockerfile(source), "Dockerfile");

describe("avoidDevDependencies in a heredoc RUN", () => {
  test.each(["<<EOF", "<<EOF sh", "<<EOF bash -e", "bash <<EOF"])(
    "flags npm ci in a body that RUN %s runs as a script",
    (run) => {
      expect(
        check(`FROM node:22\nRUN ${run}\nset -e\nnpm ci\nnpm run build\nEOF\n`)
      ).toHaveLength(1);
    }
  );

  test("an export on an earlier body line reaches the install", () => {
    expect(
      check(
        "FROM node:22\nRUN <<EOF\nexport NODE_ENV=production\nnpm ci\nEOF\n"
      )
    ).toHaveLength(0);
  });

  test.each([
    "cat <<EOF > notes.txt",
    "<<EOF cat > notes.txt",
    "<<EOF tee notes.txt",
    '<<"EOF" python3',
    "<<EOF sh -c 'cat > notes.txt'",
    "sh -c 'cat > notes.txt' <<EOF",
  ])("a body that RUN %s reads is data", (run) => {
    expect(check(`FROM node:22\nRUN ${run}\nnpm ci\nEOF\n`)).toHaveLength(0);
  });
});

describe("avoidDevDependencies after a later install", () => {
  test.each([
    "npm ci --prefix=/app/sub && npm ci --omit=dev",
    'for d in /app/a /app/b; do cd "$d" && npm ci; done && npm ci --omit=dev',
  ])("`%s` is flagged", (run) => {
    expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(1);
  });

  test.each([
    "npm ci && npm run build && npm ci --omit=dev",
    "npm ci && npm ci --omit=dev",
    "yarn install && yarn install --production",
  ])("`%s` is not flagged", (run) => {
    expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(0);
  });

  test("a prune that omits dev clears the install", () => {
    expect(
      check("FROM node:22\nRUN npm ci && npm prune --omit=dev\n")
    ).toHaveLength(0);
  });

  test("an install in a stage the final stage does not inherit is silent", () => {
    expect(
      check(
        "FROM node:22 AS build\nRUN npm ci && npm run build\nFROM node:22-slim\nCOPY --from=build /app/dist /app\n"
      )
    ).toHaveLength(0);
  });
});

describe("avoidDevDependencies after a shell keyword", () => {
  test.each([
    "if [ -f package-lock.json ]; then npm ci; fi",
    'if [ "$BUILD" = 1 ]; then npm ci; else npm ci --omit=dev; fi',
    "if [ -f a ]; then npm ci --omit=dev; else npm ci; fi",
    "for x in a; do npm ci; done",
    "while false; do npm ci; done",
    "{ npm ci; }",
    "! npm ci",
  ])("`%s` is flagged", (run) => {
    expect(check(`FROM node:22\nRUN ${run}\n`)).toHaveLength(1);
  });

  test("an install in one branch of a heredoc if is flagged", () => {
    expect(
      check(
        'FROM node:22\nRUN <<EOF\nif [ "$BUILD" = "1" ]; then npm ci; else npm ci --omit=dev; fi\nEOF\n'
      )
    ).toHaveLength(1);
  });

  test("a production install after then is silent", () => {
    expect(
      check("FROM node:22\nRUN if [ -f a ]; then npm ci --omit=dev; fi\n")
    ).toHaveLength(0);
  });
});

describe("avoidDevDependencies after a quoted keyword", () => {
  // The shell runs a command named `then`, not the install after it.
  test.each(['"then"', "'then'", "'do'", "\\then", '"{"', '"!"'])(
    "RUN %s npm ci is silent",
    (word) => {
      expect(check(`FROM node:22\nRUN ${word} npm ci\n`)).toHaveLength(0);
    }
  );
});

// Thousands of keywords in front of one install, or thousands of commands
// behind keywords, are read in linear time. The bound sits far above the
// linear time and far below the quadratic one, so a slow runner passes.
const KEYWORD_LIMIT_MS = 2000;

describe("avoidDevDependencies on a RUN with many keywords", () => {
  test.each([
    `RUN ${"then ".repeat(40_000)}npm ci`,
    `RUN ${"if a; then ".repeat(20_000)}npm ci --omit=dev`,
  ])("scans a 200,000 character RUN of keywords quickly", (line) => {
    const instructions = parseDockerfile(`FROM node:22\n${line}`);
    const start = cpuNow();

    avoidDevDependencies.check(instructions, "Dockerfile");

    expect(cpuNow() - start).toBeLessThan(KEYWORD_LIMIT_MS);
  });
});
