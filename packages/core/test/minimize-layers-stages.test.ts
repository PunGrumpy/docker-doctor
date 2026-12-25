import { expect, test } from "bun:test";

import { parseDockerfile } from "../src/index";
import { minimizeLayers } from "../src/rules/performance";

const RUNS = ["RUN touch /a", "RUN touch /b", "RUN touch /c"];

const lines = (...instructions: string[]): (number | undefined)[] =>
  minimizeLayers
    .check(parseDockerfile(instructions.join("\n")), "Dockerfile")
    .map(({ line }) => line);

test("minimize-layers reads the stages that the final image builds on", () => {
  expect(lines("FROM a AS base", ...RUNS, "FROM base", ...RUNS)).toEqual([
    2, 6,
  ]);
  expect(lines("FROM a AS base", ...RUNS, "FROM base AS b", "FROM b")).toEqual([
    2,
  ]);
});

test("minimize-layers leaves the discarded stages alone", () => {
  expect(
    lines("FROM a AS dl", ...RUNS, "FROM a", "COPY --from=dl /a /a")
  ).toEqual([]);
  expect(lines("FROM a AS dl", ...RUNS, "FROM a", ...RUNS)).toEqual([6]);
});

test("minimize-layers reads a fragment without a FROM", () => {
  expect(lines(...RUNS)).toEqual([1]);
});

test("a RUN on each side of another instruction or stage is no row", () => {
  expect(lines("FROM a", "RUN a", "RUN b", "USER c", "RUN d")).toEqual([]);
  expect(
    lines("FROM a AS b", "RUN a", "RUN b", "FROM b", "RUN c", "RUN d")
  ).toEqual([]);
});
