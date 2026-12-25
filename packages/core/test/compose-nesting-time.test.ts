import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { leastCpuMilliseconds } from "./cpu-time";

const FILE = "compose.yaml";

// The reader refuses a value that nests more than 250 levels deep. A file can hold
// many that do not.
const DEPTH = 240;
const VALUES = 160;

// A walk that is quadratic in the depth takes 4.5 seconds or more here, a linear one
// about one.
const LIMIT_MS = 3000;
const TIMEOUT_MS = 60_000;

const NESTED_VALUES: readonly (readonly [string, string])[] = [
  ["flow lists", `${"[".repeat(DEPTH)}${"]".repeat(DEPTH)}`],
  ["flow mappings", `${"{a: ".repeat(DEPTH)}${"}".repeat(DEPTH)}`],
  ["block lists", `\n  ${"- ".repeat(DEPTH)}a`],
];

describe("the reading of a deeply nested Compose file", () => {
  test.each(NESTED_VALUES)(
    "takes time linear in its size for %s",
    (_name, value) => {
      const content = Array.from(
        { length: VALUES },
        (_, index) => `x-${index}: ${value}\n`
      ).join("");

      const elapsed = leastCpuMilliseconds(() => {
        readComposeFile(content, FILE);
        createComposeLocator(content);
      }, LIMIT_MS);

      const { document } = readComposeFile(content, FILE);
      const locate = createComposeLocator(content);

      expect(elapsed).toBeLessThan(LIMIT_MS);
      expect(Object.keys(document ?? {})).toHaveLength(VALUES);
      expect(locate([`x-${VALUES - 1}`])).toBeGreaterThanOrEqual(VALUES);
    },
    TIMEOUT_MS
  );
});
