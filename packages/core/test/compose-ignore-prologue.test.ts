import { describe, expect, test } from "bun:test";

import { readComposeIgnores } from "../src/index";

const IGNORE = "# docker-doctor-ignore no-version-key";

const targets = (lines: readonly string[]) =>
  readComposeIgnores(lines.join("\n")).directives.map(({ scope }) => scope);

const PROLOGUES = [
  ["---"],
  ["", "---"],
  ["%YAML 1.2", "---"],
  ["%TAG ! tag:example.com,2026:", "---", ""],
  ["# note", "---", "# another"],
];

describe("an ignore comment in the prologue of a Compose file", () => {
  test.each(PROLOGUES.map((prologue) => [prologue] as const))(
    "covers the first line below %p from every line of it",
    (prologue) => {
      const body = ["version: '3'", "services: {}"];

      // A directive has to come before `---`, so each place is one the file
      // can hold a comment at.
      for (let place = 0; place <= prologue.length; place += 1) {
        const top = prologue.toSpliced(place, 0, IGNORE);

        expect(targets([...top, ...body])).toEqual([
          { kind: "line", line: top.length + 1 },
        ]);
      }
    }
  );

  test("above the marker of a later document it covers that line only", () => {
    expect(targets(["services: {}", IGNORE, "---", "version: '3'"])).toEqual([
      { kind: "line", line: 3 },
    ]);
  });

  test("covers nothing in a file without content", () => {
    const { directives, warnings } = readComposeIgnores(`${IGNORE}\n---\n`);

    expect(directives).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
});
