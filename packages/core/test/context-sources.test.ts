import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/parsers/dockerfile-parser";
import { orderLayers, useDockerignore } from "../src/rules/performance";

const counts = (
  instruction: string,
  directive = ""
): readonly [number, number] => {
  const instructions = parseDockerfile(
    `${directive}FROM node:22 AS build\nFROM node:22\n${instruction}\nRUN npm ci --omit=dev`
  );

  return [
    orderLayers.check(instructions, "Dockerfile").length,
    useDockerignore.check(instructions, "Dockerfile", { projectFiles: [] })
      .length,
  ];
};

describe("COPY and ADD context sources", () => {
  test.each([
    { expected: [1, 1], instruction: "COPY . /app/" },
    {
      expected: [1, 1],
      instruction: 'COPY --chown=node:node [".", "/app/"]',
    },
    { expected: [1, 1], instruction: 'ADD "." "/app/"' },
    { expected: [1, 1], instruction: "COPY package.json . /app/" },
    { expected: [0, 0], instruction: "COPY package.json ." },
    { expected: [0, 0], instruction: "COPY --from=build . /app/" },
    { expected: [1, 1], instruction: "COPY -- --from=builder . /app/" },
    { expected: [0, 0], instruction: "COPY --from=build -- . /app/" },
    { expected: [0, 0], instruction: 'COPY ["package.json", "."]' },
    { expected: [1, 0], instruction: 'COPY ["src/lib", "/app/src/lib"]' },
    { expected: [1, 1], instruction: 'ADD ["*", "/app/"]' },
    { expected: [0, 0], instruction: "COPY <<EOF /app/\n.\nEOF" },
    {
      expected: [0, 0],
      instruction: "COPY package.json <<EOF /app/\n. more\nEOF",
    },
    { expected: [1, 1], instruction: "COPY <<EOF . /app/\ntext\nEOF" },
    {
      expected: [1, 1],
      instruction: 'COPY --exclude="app *.test.js" [".", "/app/"]',
    },
    { expected: [1, 1], instruction: "COPY . #out/" },
    {
      expected: [1, 1],
      instruction: 'COPY --exclude="app --from=src" . /app/',
    },
    { expected: [0, 0], instruction: "COPY <<EOF /app/`\n. more\nEOF" },
    {
      expected: [1, 1],
      instruction: "COPY --chown=node \\\n<<EOF . /app/\ntext\nEOF",
    },
    {
      expected: [1, 1],
      instruction: "COPY <<EOF \\\n . /app/\ntext\nEOF",
    },
    {
      expected: [0, 0],
      instruction: "COPY <<EOF \\\n /app/\n. more\nEOF",
    },
  ])(
    "$instruction reports [order-layers, use-dockerignore] as $expected",
    ({ instruction, expected }) => {
      expect(counts(instruction)).toEqual(expected);
    }
  );

  test("Windows escape keeps a backslash-ended destination out of the header", () => {
    expect(counts("COPY <<EOF C:\\app\\\n. more\nEOF", "# escape=`\n")).toEqual(
      [0, 0]
    );
  });
});
