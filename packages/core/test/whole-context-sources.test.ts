import { describe, expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { orderLayers, useDockerignore } from "../src/rules/performance";

const isReordered = (...lines: string[]): boolean =>
  orderLayers.check(
    parseDockerfile(["FROM a", ...lines, "RUN npm ci"].join("\n")),
    "Dockerfile"
  ).length > 0;

const needsIgnoreFile = (...lines: string[]): boolean =>
  useDockerignore.check(
    parseDockerfile(["FROM a", ...lines].join("\n")),
    "Dockerfile",
    { projectFiles: ["Dockerfile"] }
  ).length > 0;

describe("the whole build context", () => {
  test.each([
    ".",
    "./",
    "/",
    "/.",
    "././",
    "../",
    "../..",
    "src/..",
    "*",
    "./*",
    "/*",
    '"."',
    `\${SRC:-.}`,
  ])("is copied by COPY %s", (source) => {
    for (const copy of [
      `COPY ${source} /app/`,
      `ADD ${source} /app/`,
      `COPY --chown=app package.json ${source} /app/`,
    ]) {
      expect(isReordered(copy)).toBe(true);
      expect(needsIgnoreFile(copy)).toBe(true);
    }

    expect(needsIgnoreFile(`COPY --from=b ${source} /app/`)).toBe(false);
    expect(isReordered(`COPY --from=b ${source} /app/`)).toBe(false);
  });

  test("is copied by a source with a default", () => {
    expect(isReordered("ARG SRC=.", "COPY $SRC /app/")).toBe(true);
    expect(needsIgnoreFile("ARG SRC=.", "COPY $SRC /app/")).toBe(true);
    expect(isReordered("ARG SRC", "COPY $SRC /app/")).toBe(false);
    expect(needsIgnoreFile("ARG SRC=dist", "COPY $SRC /app/")).toBe(false);
  });

  test.each(["dist", "./package.json", "/package*.json", "../lib/", "$SRC"])(
    "is not copied by COPY %s",
    (source) => {
      expect(isReordered(`COPY ${source} /app/`)).toBe(false);
      expect(needsIgnoreFile(`COPY ${source} /app/`)).toBe(false);
    }
  );
});

test("src/ is the source in every spelling, and its manifests are not", () => {
  for (const source of ["src", "./src/", "/src", "src/main.ts", "/src/*"]) {
    expect(isReordered(`COPY ${source} /app/`)).toBe(true);
    expect(needsIgnoreFile(`COPY ${source} /app/`)).toBe(false);
  }

  expect(isReordered("COPY /src/package.json /app/")).toBe(false);
});
