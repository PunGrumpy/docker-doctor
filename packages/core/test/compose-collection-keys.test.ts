import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { readComposeFile } from "../src/parsers/compose-parser";

const COMPOSE = "compose.yaml";

const refusal = (content: string): ParseError => {
  try {
    readComposeFile(content, COMPOSE);
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return error;
    }

    throw error;
  }

  throw new Error("The parser accepted the file");
};

// `docker compose config` 2.40.3 refuses each of these.
const REFUSED: [string, string[], string][] = [
  ["a list", ["x-a:", "  ? [k]", "  : v"], "line 2, column 5"],
  ["a mapping", ["x-a:", "  ? {k: v}", "  : v"], "line 2, column 5"],
  ["a nested key", ["x-a:", "  ? ? ? k", "  : v"], "line 2, column 5"],
  [
    "an alias to a list",
    ["x-a: &a [k]", "x-b:", "  *a : v"],
    "line 3, column 3",
  ],
  [
    "an alias to a mapping",
    ["x-a: &a {k: v}", "x-b: {*a : v}"],
    "line 2, column 7",
  ],
  ["a list in a set", ["x-a: !!set", "  ? [k]"], "line 2, column 5"],
  [
    "a list in an ordered map",
    ["x-a: !!omap", "  - [k]: v"],
    "line 2, column 5",
  ],
  ["a mapping in a flow list", ["x-a: [{k: v}: v]"], "line 1, column 7"],
  [
    "a list in a merged mapping",
    ["x-a:", "  <<: {? [k] : v}"],
    "line 2, column 10",
  ],
];

const NESTED_KEYS = 400;

// The code before took 8 seconds, and seven times longer each time the depth
// doubled. This code takes a few milliseconds.
const LIMIT_MS = 2000;
const TIMEOUT_MS = 120_000;

describe("a mapping key that is a list or a mapping", () => {
  test.each(REFUSED)("is refused when it is %s", (_name, lines, place) => {
    expect(refusal(`${lines.join("\n")}\n`).message).toBe(
      `A mapping key must not be a list or a mapping at ${place}`
    );
  });

  // Compose drops the value before it reads it.
  test("is accepted in a value that !reset drops", () => {
    const content =
      "services:\n  web:\n    ports: !reset\n      ? [k]\n      : v\n";

    expect(readComposeFile(content, COMPOSE)).toMatchObject({
      document: { services: { web: {} } },
      replacedPaths: [["services", "web", "ports"]],
    });
  });

  test(
    "is refused quickly however deep it nests",
    () => {
      const content = `x-a:\n  ${"? ".repeat(NESTED_KEYS)}k\n`;
      const start = performance.now();

      refusal(content);

      expect(performance.now() - start).toBeLessThan(LIMIT_MS);
    },
    TIMEOUT_MS
  );
});
