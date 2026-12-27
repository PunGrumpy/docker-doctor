import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { readComposeFile } from "../src/parsers/compose-parser";
import { cpuNow } from "./cpu-time";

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
  ["a list in pairs", ["x-a: !!pairs", "  - [k]: v"], "line 2, column 5"],
  ["a mapping in a flow list", ["x-a: [{k: v}: v]"], "line 1, column 7"],
  [
    "a list in a merged mapping",
    ["x-a:", "  <<: {? [k] : v}"],
    "line 2, column 10",
  ],
];

const NULL_KEYS: [string, string[], string][] = [
  ["left out", ["services:", "  :", "    image: a"], "line 2, column 3"],
  ["a tilde", ["services:", "  ~: {image: a}"], "line 2, column 3"],
  ["the word null", ["services:", "  null: {image: a}"], "line 2, column 3"],
  [
    "left out after a question mark",
    ["services:", "  ?", "  : {image: a}"],
    "line 3, column 3",
  ],
  [
    "left out below blank lines and a comment",
    ["services:", "  web: {image: a}", "", "  # b", "", "  : {image: b}"],
    "line 6, column 3",
  ],
  [
    "in an environment",
    ["services:", "  web:", "    environment:", "      ~: a"],
    "line 4, column 7",
  ],
  ["an alias to null", ["x-a: &a ~", "x-b: {*a : v}"], "line 2, column 7"],
  ["in a set", ["x-a: !!set", "  ? ~"], "line 2, column 5"],
  ["in an ordered map", ["x-a: !!omap", "  - ~: v"], "line 2, column 5"],
  ["in pairs", ["x-a: !!pairs", "  - ~: v"], "line 2, column 5"],
  ["in a flow list", ["x-a: [~: v]"], "line 1, column 7"],
];

const NESTED_KEYS = 400;

// Naming a property after such a key takes seconds at this depth. Refusing it
// takes milliseconds.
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
      const start = cpuNow();

      refusal(content);

      expect(cpuNow() - start).toBeLessThan(LIMIT_MS);
    },
    TIMEOUT_MS
  );
});

describe("a mapping key that is null", () => {
  test.each(NULL_KEYS)("is refused when it is %s", (_name, lines, place) => {
    expect(refusal(`${lines.join("\n")}\n`).message).toBe(
      `A mapping key must not be empty or null at ${place}`
    );
  });

  test("is accepted in a value that !reset drops", () => {
    const content = "services:\n  web:\n    ports: !reset\n      ~: v\n";

    expect(readComposeFile(content, COMPOSE)).toMatchObject({
      document: { services: { web: {} } },
      replacedPaths: [["services", "web", "ports"]],
    });
  });

  test("is left out of a merge with its value", () => {
    const content = "x-a:\n  <<: [{~: {~: v}, b: c}, {null: d}]\n  e: f\n";

    expect(readComposeFile(content, COMPOSE).document).toEqual({
      "x-a": { b: "c", e: "f" },
    });
  });

  test("is no key in quotes", () => {
    const content = `x-a: {"": a, "~": b, "null": c}\n`;

    expect(readComposeFile(content, COMPOSE).document).toEqual({
      "x-a": { "": "a", null: "c", "~": "b" },
    });
  });
});

// `docker compose config` 2.40.3 reads each of these as the plain list.
const PLAIN_ITEMS = [
  "{}",
  "{a: b}, {}",
  "[]",
  "[k]",
  "~",
  "a, ~",
  "*list",
  "*empty",
];

const RESET_ITEMS = [
  "~: !reset a",
  "{}: !reset a",
  "[k]: !reset a",
  "k: !reset a",
  "k: {~: !reset a}",
  "k: {[l]: !reset a}",
  "k: {l: {~: !reset a}}",
  "k: !!pairs [~: !reset a]",
];

describe("an item of a tagged list whose value is reset", () => {
  test.each(
    ["!!omap", "!!pairs"].flatMap((tag) =>
      RESET_ITEMS.map((item) => `${tag} [${item}]`)
    )
  )("is dropped with its key in %s", (value) => {
    const content = `x-a: ${value}\nx-b: c\n`;

    expect(readComposeFile(content, COMPOSE).document).toMatchObject({
      "x-b": "c",
    });
  });
});

describe("an item of a tagged list that is no pair", () => {
  test.each(
    ["!!omap", "!!pairs"].flatMap((tag) =>
      PLAIN_ITEMS.map((items) => `${tag} [${items}]`)
    )
  )("is no key to refuse in %s", (value) => {
    const content = `x-list: &list [k]\nx-empty: &empty ~\nx-a: ${value}\nx-b: c\n`;

    expect(readComposeFile(content, COMPOSE).document).toMatchObject({
      "x-b": "c",
    });
  });
});
