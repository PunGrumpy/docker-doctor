import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { readComposeIgnores } from "../src/parsers/compose-ignores";
import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { applyIgnores } from "../src/runners/apply-ignores";
import { runComposeRules } from "../src/runners/compose-runner";

const FILE = "compose.yaml";

const read = (yaml: string) => {
  try {
    return { value: parseCompose(yaml, FILE) };
  } catch (error: unknown) {
    return { error };
  }
};

const service = (lines: string) =>
  `services:\n  web:\n    image: nginx:1.27\n${lines}`;

// `docker compose config` 2.40.3 prints the setting named for every file here.
// The yaml package reads each file without a mistake, and without the setting.
const HIDDEN = [
  [
    "privileged behind a single-quoted value",
    service(
      "    labels:\n      note: 'it''\n  b: '\n    privileged: true\n    user: '' # '\n"
    ),
    5,
  ],
  [
    "privileged behind a double-quoted value",
    service(
      '    labels:\n      note: "it\\"\n  b: "\n    privileged: true\n    user: \\" # "\n'
    ),
    5,
  ],
  [
    "privileged behind a question mark",
    "services:\n  web: {image: 'nginx:1.27', ?privileged: true}\n",
    2,
  ],
  [
    "a capability behind a tag that holds a comma",
    service("    cap_add: [!,x ALL]\n"),
    4,
  ],
  [
    "a token behind an anchor that holds a colon",
    service("    environment:\n      API_TOKEN: &a:Hunter2Hunter2\n"),
    5,
  ],
  [
    "a token behind an anchor that holds a question mark",
    service("    environment:\n      API_TOKEN: &a?Hunter2Hunter2\n"),
    5,
  ],
] as const;

describe("a Compose file that two readers understand in two ways", () => {
  test.each(HIDDEN)("is refused for %s", (_name, yaml, line) => {
    const { error } = read(yaml);

    expect(error).toBeInstanceOf(ParseError);
    expect(String(error)).toContain(` at line ${line}, column `);
  });

  test("is refused in a later document of the file too", () => {
    const { error } = read(
      "services: {}\n---\nservices:\n  web: {?privileged: true}\n"
    );

    expect(String(error)).toContain(" at line 4, column 9");
  });

  test.each([
    ["a: {?b: c}\nd: [\n", "Flow sequence"],
    ["a: [b\n  :, c]\n", "need to be on a single line"],
  ])("keeps the error of the broken file %j", (yaml, message) => {
    expect(String(read(yaml).error)).toContain(message);
  });
});

// The same marks where every version of Compose reads them alike.
const PLAIN = [
  ["a: 'it''s'\nb: ''\nc: ''''\n", { a: "it's", b: "", c: "'" }],
  ["a: 'it''\n   s'\n", { a: "it' s" }],
  ['a: "x\\\\"\nb: "\\""\n', { a: "x\\", b: '"' }],
  ["?a: b\nc: ?d\n", { "?a": "b", c: "?d" }],
  [
    "a: [curl, 'https://b/?c=d', \"?\"]\n",
    { a: ["curl", "https://b/?c=d", "?"] },
  ],
  ["a: {? b : c}\n", { a: { b: "c" } }],
  ["a: [!!str 1, !!str 'b']\nc: !!str 2\n", { a: ["1", "b"], c: "2" }],
  [
    "a: &b-1_c d\ne: *b-1_c\nf: {g: *b-1_c}\n",
    { a: "d", e: "d", f: { g: "d" } },
  ],
  ['a: [b: c, "d":e, f::g]\n', { a: [{ b: "c" }, { d: "e" }, "f::g"] }],
  ["a: {b:, c: d}\n", { a: { b: null, c: "d" } }],
  ["a: b?\nc: 'd:'\ne:\n  - f:\n", { a: "b?", c: "d:", e: [{ f: null }] }],
] as const;

test.each(PLAIN)("reads %j", (yaml, value) => {
  expect(read(yaml)).toEqual({ value });
});

// The last colon of these is a part of the item in Compose 2.40. Later versions
// read a mapping there, and Compose then refuses the file.
test.each([
  ["[redis-cli, user:]", ["redis-cli", "user:"]],
  ["[x::, 'b']", ["x::", "b"]],
  ["[A=b :, c d:]", ["A=b :", "c d:"]],
  ["[a:, b: c, d:e:, {f: [g:]}]", ["a:", { b: "c" }, "d:e:", { f: ["g:"] }]],
  ["['a':, b: ]", [{ a: null }, { b: null }]],
])("reads the items of %s", (list, items) => {
  expect(read(`a: ${list}\n`)).toEqual({ value: { a: items } });
  expect(read(`a:\n  - ${list}\nb: c\n`)).toEqual({
    value: { a: [items], b: "c" },
  });
});

describe("a secret in brackets that ends in a colon", () => {
  const RULE = "docker-doctor/no-plaintext-secrets";

  const linesOf = (yaml: string) =>
    applyIgnores(
      runComposeRules(
        parseCompose(yaml, FILE),
        FILE,
        undefined,
        undefined,
        createComposeLocator(yaml)
      ),
      new Map([[FILE, readComposeIgnores(yaml)]])
    )
      .diagnostics.filter(({ rule }) => rule === RULE)
      .map(({ line }) => line);

  const yaml = service(
    "    environment: [A=b:,\n      API_TOKEN=Hunter2Hunter2:,\n      C=d]\n"
  );

  test("is reported on its line", () => {
    expect(linesOf(yaml)).toEqual([5]);
  });

  test("is silenced by a comment above it", () => {
    const comment = "      # docker-doctor-ignore no-plaintext-secrets\n";

    expect(linesOf(yaml.replace("      API", `${comment}      API`))).toEqual(
      []
    );
  });
});

const SEEDS = 400;

// Words that need no quotes anywhere.
const WORDS = ["a", "b c", "ALL", "x-1", "1.27.0", "k=v", "u/v:w"] as const;

const createDraw = (seed: number) => {
  let state = seed * 7919 + 1;

  return (limit: number) => {
    state = (state * 48_271) % 2_147_483_647;

    return state % limit;
  };
};

// One mapping of a list, a mapping and a text, and the file that go-yaml v3
// reads as that mapping. `tricks` lets it write a value in one of the ways
// that later versions of go-yaml read as something else.
const writeCase = (seed: number, tricks: boolean) => {
  const draw = createDraw(seed);
  const word = () => WORDS[draw(WORDS.length)] ?? "a";
  const isTrick = () => tricks && draw(3) === 0;

  const quote = (text: string) =>
    draw(2) === 0 ? `'${text}'` : JSON.stringify(text);

  const write = (text: string) => (draw(3) === 0 ? quote(text) : text);
  const items = Array.from({ length: 1 + draw(4) }, word);

  const list = items.map((item) => {
    if (isTrick()) {
      return {
        text: `${["!,a", "!x,b", "!!y[]"][draw(3)]} ${item}`,
        value: item,
      };
    }

    return draw(4) === 0
      ? { text: `${item}:`, value: `${item}:` }
      : { text: write(item), value: item };
  });

  const entries = items.map((item, index) => ({
    text: `${isTrick() ? "?" : ""}k${index}: ${write(item)}`,
    value: [`k${index}`, item] as const,
  }));

  const text = word();

  const last = isTrick()
    ? { text: `&n:${text}`, value: `:${text}` }
    : { text: write(text), value: text };

  return {
    value: {
      list: list.map((item) => item.value),
      map: Object.fromEntries(entries.map((entry) => entry.value)),
      text: last.value,
    },
    yaml: [
      `list: [${list.map((item) => item.text).join(", ")}]`,
      `map: {${entries.map((entry) => entry.text).join(", ")}}`,
      `text: ${last.text}`,
      "",
    ].join("\n"),
  };
};

describe("a mapping written in many ways", () => {
  test("is read when no version of Compose reads something else", () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { value, yaml } = writeCase(seed, false);

      expect({ seed, ...read(yaml) }).toEqual({ seed, value });
    }
  });

  test("is refused or read as Compose 2 reads it", () => {
    let refused = 0;

    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { value, yaml } = writeCase(seed, true);
      const { error, value: found } = read(yaml);

      if (error === undefined) {
        expect({ found, seed }).toEqual({ found: value, seed });
      } else {
        expect(error).toBeInstanceOf(ParseError);
        refused += 1;
      }
    }

    expect(refused).toBeGreaterThan(SEEDS / 2);
  });
});
