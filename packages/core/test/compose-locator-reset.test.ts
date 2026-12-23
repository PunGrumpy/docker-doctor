import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";

describe("createComposeLocator with !reset", () => {
  test("a sequence index skips a !reset item the parsed document drops", () => {
    const source = [
      "services:",
      "  web:",
      "    image: nginx",
      "    ports:",
      '      - !reset "1:1"',
      '      - "80:80"',
      "",
    ].join("\n");

    const { document } = readComposeFile(source, "compose.yml");
    const locate = createComposeLocator(source);

    expect(document).toMatchObject({
      services: { web: { ports: ["80:80"] } },
    });
    expect(locate(["services", "web", "ports", 0])).toBe(6);
    expect(locate(["services", "web", "ports", 1])).toBeUndefined();
  });

  test("a mapping key whose value is !reset still resolves to its own line", () => {
    const source = [
      "services:",
      "  web:",
      "    image: nginx",
      "    environment:",
      "      A: !reset null",
      "      B: b",
      "",
    ].join("\n");

    const locate = createComposeLocator(source);

    expect(locate(["services", "web", "environment", "A"])).toBe(5);
    expect(locate(["services", "web", "environment", "B"])).toBe(6);
  });

  test("items without !reset keep their own lines", () => {
    const source = [
      "services:",
      "  web:",
      "    ports:",
      '      - "80:80"',
      '      - "443:443"',
      "",
    ].join("\n");

    const locate = createComposeLocator(source);

    expect(locate(["services", "web", "ports", 0])).toBe(4);
    expect(locate(["services", "web", "ports", 1])).toBe(5);
  });

  test("an !override item stays addressable", () => {
    const source = [
      "services:",
      "  web:",
      "    ports: !override",
      '      - "80:80"',
      "",
    ].join("\n");

    const locate = createComposeLocator(source);

    expect(locate(["services", "web", "ports", 0])).toBe(4);
  });
});

const NAME_RE = /"cap_add":\["(?<name>[A-E])"\]/u;

// Five lists can set `cap_add` here: C, D under the same name in base64, E under
// an alias of that name, and A and B through the merge key. Compose drops each
// one with a `!reset` tag.
test("the line is that of the list Compose keeps, in any order of the keys", () => {
  let state = 11;
  let found = 0;

  const random = (limit: number): number => {
    state = (state * 48_271) % 2_147_483_647;

    return state % limit;
  };

  const listOf = (name: string) =>
    random(2) === 0 ? `[${name}]` : "!reset []";

  for (let round = 0; round < 500; round += 1) {
    const left = [
      `cap_add: ${listOf("C")}`,
      `!!binary Y2FwX2FkZA==: ${listOf("D")}`,
      `*k : ${listOf("E")}`,
      `<<: ${["*a", "[*a, *b]", "[*b, *a]"][random(3)]}`,
    ].filter(() => random(4) > 0);

    const keys: string[] = [];

    while (left.length > 0) {
      keys.push(...left.splice(random(left.length), 1));
    }

    const rows = [
      `x-a: &a { cap_add: ${listOf("A")} }`,
      `x-b: &b { cap_add: ${listOf("B")} }`,
      "x-k: &k cap_add",
      "services:",
      "  web:",
      "    image: nginx",
      ...keys.map((key) => `    ${key}`),
    ];

    const source = `${rows.join("\n")}\n`;
    const { document } = readComposeFile(source, "compose.yml");
    const read = JSON.stringify(document).split('"services"')[1] ?? "";
    const name = NAME_RE.exec(read)?.groups?.name;

    if (name !== undefined) {
      const mark = name < "C" ? "<<" : `[${name}]`;
      const line = rows.findIndex((row) => row.includes(mark)) + 1;
      const locate = createComposeLocator(source);

      expect({
        line: locate(["services", "web", "cap_add", 0]),
        source,
      }).toEqual({ line, source });

      found += 1;
    }
  }

  expect(found).toBeGreaterThan(250);
});
