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
    "privileged behind a comment without a blank after the hash",
    service("    command:\n    #- foo\n      |\n    privileged: true\n"),
    5,
  ],
  [
    "privileged behind an empty line and a comment",
    service("    command:\n\n# none\n      |\n    privileged: true\n"),
    6,
  ],
  [
    "privileged as a complex key behind a comment",
    service(
      "    command:\n    #- foo\n      run\n    ? privileged\n    : true\n"
    ),
    5,
  ],
  [
    "a capability behind a comment in the item before",
    service("    cap_add:\n      -\n      #none\n        |\n      - ALL\n"),
    6,
  ],
  [
    "a token behind a comment",
    service(
      "    environment:\n      A:\n      #none\n        |\n      API_TOKEN: Hunter2Hunter2\n"
    ),
    6,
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
    "a capability behind a tag that holds two brackets",
    "services:\n  web: {cap_add: [!x],[ ALL], image: 'nginx:1.27'}\n",
    2,
  ],
  [
    "a capability in the line below a tag that holds a bracket",
    service("    cap_add: [!x]\n    ALL]#: x\n"),
    4,
  ],
  [
    "a socket in the line below a tag that holds a bracket",
    service(
      "    volumes: [!x]\n    /var/run/docker.sock:/var/run/docker.sock]#: x\n"
    ),
    4,
  ],
  [
    "a token in the line below a tag that holds a bracket",
    service("    environment: [!x]\n    API_TOKEN=Hunter2Hunter2]#: x\n"),
    4,
  ],
  [
    "a token behind an anchor that holds a colon",
    service("    environment:\n      API_TOKEN: &a:Hunter2Hunter2\n"),
    5,
  ],
  [
    "a token behind an anchor that holds a hyphen and a colon",
    service("    environment:\n      API_TOKEN: &my-a:Hunter2Hunter2\n"),
    5,
  ],
  [
    "a token behind an anchor that holds a question mark",
    service("    environment:\n      API_TOKEN: &a?Hunter2Hunter2\n"),
    5,
  ],
  [
    "privileged under an alias in a merged mapping",
    `x-n: &p privileged\nx-b: &b\n  *p : true\n  privileged: false\n${service("    <<: *b\n")}`,
    4,
  ],
  [
    "a capability in the second mapping of a merged list",
    `x-a: &a { init: true }\nx-b: &b\n  cap_add: [ALL]\n  !!binary Y2FwX2FkZA==: []\n${service("    <<: [*a, *b]\n")}`,
    4,
  ],
  [
    "privileged in a service of a merged mapping",
    "x-n: &w web\nservices:\n  <<:\n    *w : { image: nginx:1.27, privileged: true }\n    web: { image: nginx:1.27 }\n",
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

// Compose 2.40 refuses these, or leaves the empty item out. Later versions read
// what stands here.
test.each([
  ["a: [!x ]\n", { a: [""] }],
  ["a: [b, !x ]\n", { a: ["b", ""] }],
  ["a: [!x, c]\n", { a: ["", "c"] }],
  [
    "a: [[b, !x ], [c, !x ]]\n",
    {
      a: [
        ["b", ""],
        ["c", ""],
      ],
    },
  ],
  ["a: [{b: !x},{c: [!x ]}]\n", { a: [{ b: "" }, { c: [""] }] }],
  ["a: {b: !x}\n", { a: { b: "" } }],
  ["a: {b: !x, c: d}\n", { a: { b: "", c: "d" } }],
  ["a: {b: !!str,\n  'c' : d}\n", { a: { b: "", c: "d" } }],
  ["a: {b: !x, }\n", { a: { b: "" } }],
  ["a: {b: !x, # c\n  # d, e\n}\n", { a: { b: "" } }],
  ["a: {b: !x, # c\n\n  d: e}\n", { a: { b: "", d: "e" } }],
])("reads the tag without a value in %j", (yaml, value) => {
  expect(read(yaml)).toEqual({ value });
});

// To Compose 2.40 the comma or the bracket is a part of each of these tags.
test.each([
  "a: [!x]\n",
  "a: [[b, !x], c]\n",
  "a: [!x,y b]\n",
  "a: [b, !x]: c]\n",
  "a: {b: [!x],[ c]}\n",
  "a: {b: [!x],:[ c]}\n",
  "a: [[!x]]: c]]\n",
  "a: {b: !x,c: d}\n",
  "a: {b: !x, true}\n",
  "a: {b: !x, # c\n  true}\n",
  "a: {b: !x, c:d}\n",
  "a: {b: !x, c:}\n",
  "a: {b: !x, c :d}\n",
])("refuses the tag in %j", (yaml) => {
  expect(String(read(yaml).error)).toContain("A tag ends only at a blank");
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

// Every order of any of these keys.
const keyOrders = (keys: readonly string[]): string[][] => [
  [],
  ...keys.flatMap((key) =>
    keyOrders(keys.filter((other) => other !== key)).map((rest) => [
      key,
      ...rest,
    ])
  ),
];

const USER_RE = /"services".*"user":"(?<name>u\d)"/u;
const LINE_RE = /at line \d+/u;

// The user of the service, or the line at which the file is refused.
const readUser = (yaml: string): string | undefined => {
  const result = read(yaml);

  return (
    LINE_RE.exec(String(result.error))?.[0] ??
    USER_RE.exec(JSON.stringify(result))?.groups?.name
  );
};

const SPELLINGS = ["user", "*u ", "!!binary dXNlcg=="] as const;
const MERGES = ["*b", "[*a, *b]", "{ <<: *b }"] as const;

// Compose drops a pair with a `!reset` value before it reads the mapping. Both
// `docker compose config` 2.40.3 and compose-go 2.18 print the user expected here,
// and they print different ones for each file that is refused.
test.each([0, 1, 2, 3, 4, 5, 6, 7])(
  "a key in several spellings sets the last value, and is refused in a merged mapping (resets %d)",
  (resets) => {
    for (const keys of keyOrders(SPELLINGS)) {
      const pairs = keys.map((key, index) => {
        const isReset = Math.floor(resets / 2 ** index) % 2 === 1;

        return {
          isReset,
          line: `at line ${index + 4}`,
          text: `${key}: ${isReset ? "!reset " : ""}u${index}\n`,
          user: `u${index}`,
        };
      });

      const kept = pairs.filter(({ isReset }) => !isReset);
      const own = pairs.map(({ text }) => `    ${text}`).join("");
      const shared = pairs.map(({ text }) => `  ${text}`).join("");
      const head = "x-n: [&u user, &a { init: true }]\nx-b: &b\n  tty: true\n";
      const yaml = `${head}${service(own)}`;

      expect({ user: readUser(yaml), yaml }).toEqual({
        user: kept.at(-1)?.user,
        yaml,
      });

      for (const merge of MERGES) {
        const entry = `    <<: ${merge}\n`;
        const file = `${head}${shared}${service(entry)}`;

        expect({ file, user: readUser(file) }).toEqual({
          file,
          user: kept[1]?.line ?? kept[0]?.user,
        });
      }
    }
  }
);

const SEEDS = 400;

const createDraw = (seed: number) => {
  let state = seed * 7919 + 1;

  return (limit: number) => {
    state = (state * 48_271) % 2_147_483_647;

    return state % limit;
  };
};

// Values that stand on lines of their own, below their key.
const VALUES_BELOW = [
  { found: "", text: "    |" },
  { found: "", text: "    >-" },
  { found: "b\nc\n", text: "    |\n     b\n     c" },
  { found: "b", text: "    b" },
  { found: "b c", text: "    b\n    c" },
  { found: "b", text: "    'b'" },
  { found: ["b", "c"], text: "    - b\n    - c" },
  { found: { b: "c" }, text: "    b: c" },
  { found: ["b", "c"], text: "    [b, c]" },
] as const;

// A mapping with such values, and comments and empty lines above them. To YAML
// none of those says anything about the value.
const writeBelow = (seed: number) => {
  const draw = createDraw(seed);
  const lines = ["a:"];
  const entries: [string, (typeof VALUES_BELOW)[number]["found"]][] = [];
  // Whether each comment stands further right than its key.
  let isDeep = true;

  for (let index = 0; index <= 1 + draw(3); index += 1) {
    lines.push(draw(4) === 0 ? `  ? k${index}\n  :` : `  k${index}:`);

    for (let count = draw(3); count > 0; count -= 1) {
      const column = draw(6);

      isDeep &&= column > 2;
      lines.push(
        draw(3) === 0 ? "" : " ".repeat(column) + ["#c", "# c"][draw(2)]
      );
    }

    const { found, text } = VALUES_BELOW[draw(9)] ?? VALUES_BELOW[0];

    lines.push(text);
    entries.push([`k${index}`, found]);
  }

  return {
    isDeep,
    value: { a: Object.fromEntries(entries) },
    yaml: `${lines.join("\n")}\n`,
  };
};

// Words that need no quotes anywhere.
const WORDS = ["a", "b c", "ALL", "x-1", "1.27.0", "k=v", "u/v:w"] as const;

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

describe("a mapping with values below comments", () => {
  test("is read or refused, and read when no comment stands left of a value", () => {
    let refused = 0;

    for (let seed = 1; seed <= 5 * SEEDS; seed += 1) {
      const { isDeep, value, yaml } = writeBelow(seed);
      const { error, value: found } = read(yaml);

      if (error === undefined || isDeep) {
        expect({ found, seed }).toEqual({ found: value, seed });
      } else {
        expect(error).toBeInstanceOf(ParseError);
        refused += 1;
      }
    }

    expect(refused).toBeGreaterThan(SEEDS / 2);
    expect(refused).toBeLessThan(4 * SEEDS);
  });
});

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
