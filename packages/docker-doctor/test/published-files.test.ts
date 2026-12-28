import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import packageJson from "../package.json" with { type: "json" };

const PACKAGE_DIR = path.join(import.meta.dir, "..");

const LOCAL_IMPORT =
  /\b(?:from|import|require)[\s(]*["'](?<file>\.[^"']+)["']/gu;

const built = readdirSync(path.join(PACKAGE_DIR, "dist")).map(
  (file) => `dist/${file}`
);

const entries = [
  ...Object.values(packageJson.bin),
  ...Object.values(packageJson.exports["."]).flatMap((target) =>
    Object.values(target)
  ),
].map((file) => path.posix.normalize(file));

const reach = (files: string[]): Set<string> => {
  const reached = new Set(files);

  // A Set also visits the files that are added while it is read.
  for (const file of reached) {
    const source = readFileSync(path.join(PACKAGE_DIR, file), "utf-8");

    for (const { groups } of source.matchAll(LOCAL_IMPORT)) {
      const target = path.posix.join(
        path.posix.dirname(file),
        groups?.file ?? ""
      );

      if (built.includes(target)) {
        reached.add(target);
      }
    }
  }

  return reached;
};

test("dist holds only files that the bin or an export can reach", () => {
  const reached = reach(entries);

  expect(entries.filter((file) => !built.includes(file))).toEqual([]);
  expect(
    built.filter((file) => !reached.has(file.replace(/\.map$/u, "")))
  ).toEqual([]);
});
