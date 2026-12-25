import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { readComposeIgnores } from "../src/parsers/compose-ignores";
import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { redactComposeLines } from "../src/rules/redact-compose";

const FILE = "compose.yaml";
const SERVICES = "services:\n  web:\n    image: nginx:1.27.0\n";

const NESTED: readonly (readonly [string, (depth: number) => string])[] = [
  ["block lists", (depth) => `x: \n  ${"- ".repeat(depth)}a\n`],
  [
    "block mappings",
    (depth) =>
      Array.from(
        { length: depth },
        (_, index) => `${" ".repeat(index)}x-a:\n`
      ).join(""),
  ],
  ["mapping keys", (depth) => `x: \n  ${"? ".repeat(depth)}a\n`],
  ["flow lists", (depth) => `x: ${"[".repeat(depth)}${"]".repeat(depth)}\n`],
  [
    "flow mappings",
    (depth) => `x: ${"{a: ".repeat(depth)}${"}".repeat(depth)}\n`,
  ],
  ["open flow lists", (depth) => `x: ${"[".repeat(depth)}\n`],
];

describe("a Compose file that nests", () => {
  test.each(NESTED.filter(([name]) => !/keys|open/u.test(name)))(
    "240 levels of %s is read",
    (_name, nest) => {
      const { document } = readComposeFile(`${SERVICES}${nest(240)}`, FILE);

      expect(document).toMatchObject({
        services: { web: { image: "nginx:1.27.0" } },
      });
    }
  );

  describe.each([260, 1000])("%d levels", (depth) => {
    test.each(NESTED)("of %s is refused with a line", (_name, nest) => {
      const read = () => readComposeFile(`${SERVICES}${nest(depth)}`, FILE);

      expect(read).toThrow(ParseError);
      expect(read).toThrow(
        /Values nest more than 250 levels deep at line \d+, column \d+/u
      );
    });

    test.each(NESTED)("of %s stops no other reader", (_name, nest) => {
      const content = `${SERVICES}# docker-doctor-ignore use-version-tag\n${nest(depth)}`;

      expect(readComposeIgnores(content)).toBeDefined();
      expect(createComposeLocator(content)(["services", "web"])).toBe(2);
      expect(redactComposeLines(content.split("\n"))).toHaveLength(
        content.split("\n").length
      );
    });
  });
});
