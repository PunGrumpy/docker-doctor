import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { readComposeFile } from "../src/parsers/compose-parser";

const COMPOSE = "compose.yaml";

const errorOf = (content: string): string => {
  try {
    readComposeFile(content, COMPOSE);
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return error.message;
    }

    throw error;
  }

  throw new Error("the file was read without an error");
};

const yaml = (...lines: string[]): string => `${lines.join("\n")}\n`;

describe("duplicate keys in a Compose file", () => {
  test.each([
    [
      "at the top level",
      yaml("services:", "  web:", "    image: a", "services:", "  db: {}"),
      "Map keys must be unique at line 4, column 1",
    ],
    [
      "in services",
      yaml("services:", "  web:", "    image: a", "  web:", "    image: b"),
      "Map keys must be unique at line 4, column 3",
    ],
    [
      "in a service",
      yaml("services:", "  web:", "    image: a", "    image: b"),
      "Map keys must be unique at line 4, column 5",
    ],
    [
      "inside a merged mapping",
      yaml(
        "x-base: &base",
        "  image: a",
        "  image: b",
        "services:",
        "  web:",
        "    <<: *base"
      ),
      "Map keys must be unique at line 3, column 3",
    ],
    [
      "written twice beside a merge key that sets it",
      yaml(
        "x-base: &base",
        "  image: a",
        "services:",
        "  web:",
        "    <<: *base",
        "    image: b",
        "    image: c"
      ),
      "Map keys must be unique at line 7, column 5",
    ],
    [
      "spelled once quoted and once plain",
      yaml("services:", "  web:", "    image: a", '    "image": b'),
      "Map keys must be unique at line 4, column 5",
    ],
    [
      "that resolve to the same number",
      yaml("x-k:", "  1: a", "  0x1: b", "services: {}"),
      "Map keys must be unique at line 3, column 3",
    ],
    [
      "that resolve to null",
      yaml("x-k:", "  ~: a", "  null: b", "services: {}"),
      "Map keys must be unique at line 3, column 3",
    ],
    [
      "after a tag",
      yaml("services:", "  web:", "    image: a", "    !!str image: b"),
      "Map keys must be unique at line 4, column 11",
    ],
    [
      "after an anchor",
      yaml("services:", "  web:", "    image: a", "    &k image: b"),
      "Map keys must be unique at line 4, column 8",
    ],
    [
      "in a flow mapping",
      yaml("services: {web: {image: a, image: b}}"),
      "Map keys must be unique at line 1, column 28",
    ],
    [
      "in a later YAML document",
      yaml(
        "services: {}",
        "---",
        "services:",
        "  web:",
        "    a: 1",
        "    a: 2"
      ),
      "Map keys must be unique at line 6, column 5",
    ],
    [
      "in a value before a later duplicate",
      yaml(
        "services:",
        "  web:",
        "    environment:",
        "      A: 1",
        "      A: 2",
        "  web:",
        "    image: b"
      ),
      "Map keys must be unique at line 5, column 7",
    ],
    [
      "when the later key is empty",
      yaml("x-a:", "  ~: a", "  : b", "services: {}"),
      "Map keys must be unique at line 3, column 3",
    ],
    [
      "when both keys are empty",
      yaml("x-a:", "  : a", "  : b", "services: {}"),
      "Map keys must be unique at line 3, column 3",
    ],
    [
      "when both explicit keys are empty",
      yaml("x-a:", "  ?", "  : a", "  ? ", "  : b", "services: {}"),
      "Map keys must be unique at line 5, column 3",
    ],
    [
      "in a flow mapping before a repeat inside its value",
      yaml("x-a: {a: 1,", "  a: {b: 1,", "   b: 2}}", "services: {}"),
      "Map keys must be unique at line 2, column 3",
    ],
    [
      "before a syntax error",
      yaml("services:", "  web:", "    image: a", "    image: b", "  db: [a"),
      "Map keys must be unique at line 4, column 5",
    ],
    [
      "after a syntax error",
      yaml("services:", "  db: [a", "  web:", "    image: a", "    image: b"),
      "Flow sequence in block collection must be sufficiently indented and end with a ] at line 3, column 3",
    ],
  ])("are rejected %s", (_name, content, message) => {
    expect(errorOf(content)).toBe(message);
  });

  test.each([
    [
      "a key a merge key also sets",
      yaml(
        "x-base: &base",
        "  image: a",
        "services:",
        "  web:",
        "    <<: *base",
        "    image: b"
      ),
      { image: "b" },
    ],
    [
      "two merge keys",
      yaml(
        "x-a: &a",
        "  image: a",
        "x-b: &b",
        "  restart: always",
        "services:",
        "  web:",
        "    <<: *a",
        "    <<: *b"
      ),
      { image: "a", restart: "always" },
    ],
    [
      "a number and a string that read alike",
      yaml("services:", "  web:", "    1: a", '    "1": b'),
      { "1": "b" },
    ],
    [
      "two NaN keys",
      yaml("services:", "  web:", "    .nan: a", "    .NaN: b"),
      { NaN: "b" },
    ],
    [
      "two equal sequence keys",
      yaml(
        "services:",
        "  web:",
        "    ? [a]",
        "    : 1",
        "    ? [a]",
        "    : 2"
      ),
      { "[ a ]": 2 },
    ],
    [
      "one alias used as a key twice",
      yaml("x-k: &k image", "services:", "  web:", "    *k : a", "    *k : b"),
      { image: "b" },
    ],
  ])("are allowed for %s", (_name, content, web) => {
    const { document } = readComposeFile(content, COMPOSE);

    expect(document).toMatchObject({ services: { web } });
  });

  test.each([
    [
      "a block list",
      yaml("x-a: !!pairs", "  - a: 1", "  - a: 2", "services: {}"),
    ],
    [
      "a block list under YAML 1.1",
      yaml(
        "%YAML 1.1",
        "---",
        "x-a: !!pairs",
        "  - a: 1",
        "  - a: 2",
        "services: {}"
      ),
    ],
    ["a flow list", yaml("x-a: !!pairs [a: 1, a: 2]", "services: {}")],
  ])("are allowed in a !!pairs list written as %s", (_name, content) => {
    const { document } = readComposeFile(content, COMPOSE);

    expect(document).toMatchObject({ "x-a": [{ a: 1 }, { a: 2 }] });
  });

  test.each([
    [
      "!!omap",
      yaml("x-a: !!omap", "  - a: 1", "  - a: 2", "services: {}"),
      "Ordered maps must not include duplicate keys: a at line 1, column 6",
    ],
    [
      "!!set",
      yaml("x-a: !!set", "  ? a", "  ? a", "services: {}"),
      "Map keys must be unique at line 3, column 5",
    ],
  ])("are rejected in an %s", (_name, content, message) => {
    expect(errorOf(content)).toBe(message);
  });
});
