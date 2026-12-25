import { expect, test } from "bun:test";
import path from "node:path";

import { joinPaths, normalizePath } from "../src/parsers/posix-path";
import { createRandom } from "./random";

// Bun takes a name that ends in two dots, such as `a..`, for a parent directory.
const SEGMENTS = ["", "", ".", "..", "..", "a", "b c", "~", ".a", "é"];
const ROUNDS = 20_000;

test("a path is what path.posix makes of it", () => {
  const random = createRandom(20_261_225);

  const createPath = (): string =>
    Array.from(
      { length: Math.floor(random() * 8) },
      () => SEGMENTS[Math.floor(random() * SEGMENTS.length)]
    ).join("/");

  for (let round = 0; round < ROUNDS; round += 1) {
    const paths = [createPath(), createPath()];

    expect([paths, normalizePath(paths[0]), joinPaths(...paths)]).toEqual([
      paths,
      path.posix.normalize(paths[0]),
      path.posix.join(...paths),
    ]);
  }
});

test("a name may end in dots", () => {
  expect(normalizePath("a../...././..")).toBe("a..");
});
