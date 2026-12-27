import { describe, expect, test } from "bun:test";

import {
  createComposeLocator,
  readComposeFile,
} from "../src/parsers/compose-parser";
import { composeField } from "../src/parsers/compose-value";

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

// A seeded generator, so every run writes the same files.
const createRandom = (seed: number) => {
  let state = seed;

  return (limit: number): number => {
    state = (state * 48_271) % 2_147_483_647;

    return state % limit;
  };
};

const NAME_RE = /"cap_add":\["(?<name>[A-E])"\]/u;

// Five lists can set `cap_add` here: C, D under the same name in base64, E under
// an alias of that name, and A and B through the merge key. Compose drops each
// one with a `!reset` tag.
test("the line is that of the list Compose keeps, in any order of the keys", () => {
  const random = createRandom(11);
  let found = 0;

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

const FIRST_DOCUMENT = `services:
  web:
    image: nginx
    privileged: true
    cap_add: [ALL]
---
`;

const readBoth = (second: string) => {
  const source = `${FIRST_DOCUMENT}${second}`;
  const locate = createComposeLocator(source);

  return {
    capability: (index: number) =>
      locate(["services", "web", "cap_add", index]),
    document: readComposeFile(source, "compose.yml").document,
    privileged: locate(["services", "web", "privileged"]),
  };
};

// The path of a tag has the text of each key, so for an alias the name of its
// anchor, and for a `!!binary` key the base64.
describe("a tag below a key that is not written by its name", () => {
  test.each([
    [
      "an alias",
      "x-n: &p privileged\nservices:\n  web:\n    *p : !reset false\n",
    ],
    [
      "a !!binary key",
      "services:\n  web:\n    !!binary cHJpdmlsZWdlZA==: !reset false\n",
    ],
    [
      "an alias for the service",
      "x-w: &w web\nservices:\n  *w :\n    privileged: !reset false\n",
    ],
    [
      "a list of merged mappings",
      "services:\n  web:\n    <<: [{ privileged: !reset false }]\n",
    ],
  ])("leaves what an earlier document sets: %s", (_name, second) => {
    const { document, privileged } = readBoth(second);

    expect(document).toMatchObject({ services: { web: { privileged: true } } });
    expect(privileged).toBe(4);
  });

  test("adds the items of an !override to the list before it", () => {
    const { capability, document } = readBoth(
      "x-n: &c cap_add\nservices:\n  web:\n    *c : !override [CHOWN]\n"
    );

    expect(document).toMatchObject({
      services: { web: { cap_add: ["ALL", "CHOWN"] } },
    });
    expect([capability(0), capability(1)]).toEqual([5, 10]);
  });

  test("deletes the setting that has the name of the anchor", () => {
    const { document, privileged } = readBoth(
      "x-n: &privileged cap_add\nservices:\n  web:\n    *privileged : !override [CHOWN]\n"
    );

    expect(document).toEqual({
      services: { web: { cap_add: ["ALL", "CHOWN"], image: "nginx" } },
      "x-n": "cap_add",
    });
    expect(privileged).toBe(10);
  });
});

// Keys that stand for `cap_add`, and the text that Compose puts in the path.
const KEYS = [
  { text: "cap_add", written: "cap_add" },
  { text: "c", written: "*c " },
  { text: "cap_add", written: "*cap_add " },
  { text: "Y2FwX2FkZA==", written: "!!binary Y2FwX2FkZA==" },
] as const;

const VALUES = [
  { adds: true, isTagged: false, written: "[B]" },
  { adds: true, isTagged: true, written: "!override [B]" },
  { adds: false, isTagged: true, written: "!reset [B]" },
  { adds: false, isTagged: false, written: "" },
] as const;

// Where the second document writes the key, and whether the index of a list
// stands in the path.
const PLACES = [
  { isListed: false, write: (pair: string) => `    ${pair}` },
  { isListed: false, write: (pair: string) => `    <<: { ${pair} }` },
  { isListed: true, write: (pair: string) => `    <<: [{ ${pair} }]` },
] as const;

const FILES = KEYS.flatMap((key) =>
  VALUES.flatMap((value) =>
    PLACES.map(({ isListed, write }) => ({
      ...value,
      isDeleted: value.isTagged && key.text === "cap_add" && !isListed,
      row: write(`${key.written}: ${value.written}`),
    }))
  )
);

// `docker compose config` 2.40.3 and compose-go 2.18 print the list expected here.
test.each(FILES)(
  "a second document that writes $row leaves the lists that Compose leaves",
  ({ adds, isDeleted, row }) => {
    const { capability, document } = readBoth(
      `x-n: [&c cap_add, &cap_add cap_add]\nservices:\n  web:\n${row}\n`
    );

    const items = [
      ...(isDeleted ? [] : [{ item: "ALL", line: 5 }]),
      ...(adds ? [{ item: "B", line: 10 }] : []),
    ];

    const listed = items.map(({ item }) => item);

    expect(composeField(composeField(document, "services"), "web")).toEqual({
      image: "nginx",
      privileged: true,
      ...(listed.length > 0 && { cap_add: listed }),
    });
    expect([0, 1, 2].map((index) => capability(index))).toEqual(
      [0, 1, 2].map((index) => items[index]?.line)
    );
  }
);

test("a !reset beside a merge key leaves the list of the merged mapping", () => {
  const { capability, document } = readBoth(
    "x-b: &b { cap_add: [SYS_ADMIN] }\nservices:\n  web:\n    <<: *b\n    cap_add: !reset []\n"
  );

  expect(document).toMatchObject({
    services: { web: { cap_add: ["SYS_ADMIN"] } },
  });
  expect(capability(0)).toBe(10);
});

test("an empty value in a later document leaves the line of the value before it", () => {
  const { document, privileged } = readBoth(
    "services:\n  web:\n    privileged:\n"
  );

  expect(document).toMatchObject({ services: { web: { privileged: true } } });
  expect(privileged).toBe(4);
});

const TAGS = ["", "", "!reset ", "!override "] as const;

// A second mapping can hold the tag of a setting: one that `services` merges, or
// the same service under an alias of its name, which stands behind it.
const taggedDocument = (
  random: (limit: number) => number,
  name: () => string
): string[] => {
  const setting = () => `cap_add: ${TAGS[random(TAGS.length)]}[${name()}]`;

  const places = [
    [`  <<: { web: { ${setting()} } }`],
    [
      "  web:",
      ...[`    <<: { ${setting()} }`, `    ${setting()}`].filter(
        () => random(3) > 0
      ),
      "    init: true",
    ],
    [`  *web : { ${setting()} }`],
    [`  *w : { ${setting()} }`],
  ];

  return [
    "x-names: [&web web, &w web]",
    "services:",
    ...places.filter(() => random(2) === 0).flat(),
  ];
};

test("each item of a list is on the row that writes it, wherever the tags stand", () => {
  const random = createRandom(7);
  let found = 0;

  for (let round = 0; round < 1000; round += 1) {
    let items = 0;

    const name = () => {
      items += 1;

      return `C${items}`;
    };

    const rows = [
      "services:",
      "  web:",
      `    cap_add: [${name()}]`,
      ...Array.from({ length: 1 + random(2) }, () => [
        "---",
        ...taggedDocument(random, name),
      ]).flat(),
    ];

    const source = `${rows.join("\n")}\n`;
    const { document } = readComposeFile(source, "compose.yml");
    const read = JSON.stringify(document).match(/C\d+/gu) ?? [];
    const locate = createComposeLocator(source);

    expect({
      lines: read.map((_item, index) =>
        locate(["services", "web", "cap_add", index])
      ),
      source,
    }).toEqual({
      lines: read.map(
        (item) => rows.findIndex((row) => row.includes(`[${item}]`)) + 1
      ),
      source,
    });
    found += read.length;
  }

  expect(found).toBeGreaterThan(1000);
});
