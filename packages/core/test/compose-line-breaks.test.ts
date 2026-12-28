import { describe, expect, test } from "bun:test";

import { ParseError } from "../src/errors";
import { readComposeIgnores } from "../src/parsers/compose-ignores";
import {
  createComposeLocator,
  parseCompose,
} from "../src/parsers/compose-parser";
import { applyIgnores } from "../src/runners/apply-ignores";
import { runComposeRules } from "../src/runners/compose-runner";
import { fingerprintDiagnostics } from "../src/runners/fingerprint";
import type { ComposeValue } from "../src/types/index";
import { cpuNow } from "./cpu-time";

const FILE = "compose.yaml";
const PRIVILEGED = "docker-doctor/no-privileged-service";

const scan = (yaml: string) =>
  applyIgnores(
    runComposeRules(
      parseCompose(yaml, FILE),
      FILE,
      undefined,
      undefined,
      createComposeLocator(yaml)
    ),
    new Map([[FILE, readComposeIgnores(yaml)]])
  ).diagnostics;

const linesOf = (yaml: string, rule: string) =>
  scan(yaml)
    .filter((diagnostic) => diagnostic.rule === rule)
    .map(({ line }) => line);

const verdictOf = (yaml: string) =>
  fingerprintDiagnostics(scan(yaml), { [FILE]: yaml }).map(
    ({ fingerprint, line, rule }) => ({ fingerprint, line, rule })
  );

// go-yaml, which reads the files for Compose, ends a line at each of these.
// `docker compose config` 2.40.3 prints `privileged: true` for every file
// below that sets it.
const BREAKS = [
  ["a carriage return", "\r"],
  ["a next line character", "\u0085"],
  ["a line separator", "\u2028"],
  ["a paragraph separator", "\u2029"],
] as const;

// What a value holds for a line break inside quotes or brackets.
const foldedAs = (lineBreak: string): string =>
  lineBreak < "\u2028" ? " " : lineBreak;

describe.each(BREAKS)("a Compose line that ends in %s", (_name, lineBreak) => {
  test("hides no setting behind a comment", () => {
    const yaml = `services:\n  web:\n    image: nginx:1.27 # pinned${lineBreak}    privileged: true\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([3]);
  });

  test("keeps the line numbers an editor shows below it", () => {
    const yaml = `services:\n  web:\n    image: nginx:1.27${lineBreak}    restart: always\n    privileged: true\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([4]);
  });

  test("can end the only line of the file", () => {
    const yaml = ["services:", "  web:", "    privileged: true", ""].join(
      lineBreak
    );

    expect(linesOf(yaml, PRIVILEGED)).toEqual([1]);
  });

  test("ends an ignore comment, which silences its own line only", () => {
    const ignored = `services:\n  web: # docker-doctor-ignore no-privileged-service${lineBreak}    privileged: true\n  db:\n    privileged: true\n`;

    const above = `services:\n  web:\n    # docker-doctor-ignore no-privileged-service${lineBreak}    privileged: true\n    cap_add: [ALL]\n`;

    expect(linesOf(ignored, PRIVILEGED)).toEqual([4]);
    expect(linesOf(above, PRIVILEGED)).toEqual([4]);
  });

  test("keeps two comments on one line above the setting they stand on", () => {
    const yaml = `services:\n  web:\n    # docker-doctor-ignore no-privileged-service${lineBreak}    # note\n    privileged: true\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([]);
  });

  test("leaves a line blank that holds nothing else", () => {
    const yaml = `services:\n  web:\n    # docker-doctor-ignore no-privileged-service\n${lineBreak}\n    privileged: true\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([]);
  });

  test("gives an error the line an editor shows", () => {
    const yaml = `services:${lineBreak}  web:${lineBreak}    image: a\n    image: b\n`;

    expect(() => parseCompose(yaml, FILE)).toThrow("at line 2, column 5");
  });
});

// Text copied from a web page or a document can hold these characters, and an
// editor may show nothing. Compose asks for no indentation after them here.
describe.each(BREAKS)("%s inside a value", (_name, lineBreak) => {
  test.each([
    ["double quotes", `command: "echo a${lineBreak}b"`],
    ["single quotes", `command: 'echo a${lineBreak}b'`],
    ["a quoted list item", `environment: ["A=x${lineBreak}y"]`],
    ["a flow list", `cap_drop: [NET_RAW,${lineBreak}MKNOD]`],
    ["a flow mapping", `labels: {a: b,${lineBreak}c: d}`],
    ["a flow list with a comment", `cap_drop: [A, # b\n${lineBreak}      C]`],
  ])("keeps a file readable: %s", (_context, setting) => {
    const yaml = `services:\n  web:\n    ${setting}\n    privileged: true # why\n`;
    const line = yaml.slice(0, yaml.indexOf("privileged")).split("\n").length;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([line]);
  });

  test("separates the items of a flow list", () => {
    const yaml = `services:\n  web:\n    cap_add: [NET_RAW,${lineBreak}ALL]\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([3]);
  });

  test("still ends a comment in the same file", () => {
    const yaml = `services:\n  web:\n    command: "a${lineBreak}      b" # c${lineBreak}    privileged: true\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([3]);
  });

  test("still ends a comment inside a flow list", () => {
    const yaml = `services:\n  web:\n    cap_add: [NET_RAW, # c${lineBreak}      ALL]\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([3]);
  });

  test("still ends a line of a block of text", () => {
    const yaml = `services:\n  web:\n    command: |\n      echo "a${lineBreak}    privileged: true # "\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([4]);
  });
});

// The text behind the break inside the quotes stands at the left margin, where
// no value goes on after a newline.
describe.each(BREAKS)("%s inside quotes ends no line", (_name, lineBreak) => {
  test.each([
    ["a comment", `# it's${lineBreak}    # "note`],
    ["a plain value", `restart: always${lineBreak}    init: true`],
    ["a quoted value", `restart: "always"${lineBreak}    init: true`],
    ["a block of text", `command: |\n      a "${lineBreak}      b [`],
    ["a comment in a list", `cap_drop: [A, # it's${lineBreak}      B]`],
  ])("and one behind %s does", (_place, setting) => {
    const quoted = `labels: ["a${lineBreak}b"]`;

    for (const settings of [
      [quoted, setting],
      [setting, quoted],
    ]) {
      const yaml = `services:\n  web:\n    ${settings.join("\n    ")}\n    privileged: true\n`;
      const line = yaml.slice(0, yaml.indexOf("privileged")).split("\n").length;

      expect(linesOf(yaml, PRIVILEGED)).toEqual([line]);
    }
  });
});

// In double quotes, a backslash takes the break behind it and the blanks after
// that out of the value. `docker compose config` 2.40.3 prints ALL for each
// `cap_add` here.
describe.each(BREAKS)("a backslash in front of %s", (_name, lineBreak) => {
  test("hides no capability", () => {
    const yaml = `services:\n  web:\n    cap_add: ["A\\${lineBreak}      LL"]\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([3]);
  });

  test("hides no key", () => {
    const yaml = `services:\n  web:\n    ? "privi\\${lineBreak}      leged"\n    : true\n`;

    expect(linesOf(yaml, PRIVILEGED)).toEqual([3]);
  });

  test("makes a file unreadable that goes on without a blank", () => {
    const yaml = `services:\n  web:\n    cap_add: ["A\\${lineBreak}LL"]\n`;

    expect(() => parseCompose(yaml, FILE)).toThrow(ParseError);
  });

  test("is text of its own behind another backslash", () => {
    expect(parseCompose(`x-a: "a\\\\${lineBreak}b"\n`, FILE)).toEqual({
      "x-a": `a\\${foldedAs(lineBreak)}b`,
    });
  });
});

// Each piece of a text in double quotes, and what go-yaml reads it as.
const QUOTED_PIECES = [
  ["a", "a"],
  ["b c", "b c"],
  ["\\\\", "\\"],
  ['\\"', '"'],
  ["\\t", "\t"],
  ["d\re", "d e"],
  ["f\u0085g", "f g"],
  ["h\u2028i", "h\u2028i"],
  ["\\\r  j", "j"],
  ["\\\u0085 k", "k"],
  ["\\\u2028  l", "l"],
  ["\\\u2029 m", "m"],
  ["\\\r\n  n", "n"],
] as const;

test("reads any mix of escapes and line breaks in quotes as go-yaml does", () => {
  let state = 7;

  for (let round = 0; round < 500; round += 1) {
    let written = "";
    let value = "";

    for (let length = 0; length < 6; length += 1) {
      state = (state * 48_271) % 2_147_483_647;

      const [piece, read] = QUOTED_PIECES[state % QUOTED_PIECES.length] ?? [
        "",
        "",
      ];

      written += piece;
      value += read;
    }

    expect(parseCompose(`x-a: "${written}"\n`, FILE)).toEqual({
      "x-a": value,
    });
  }
});

// Settings with the line break `inside` in a value and `end` behind it, and the
// value go-yaml reads. Each goes on at the left margin where go-yaml allows it.
const settingsWith = (
  inside: string,
  end: string
): readonly (readonly [string, ComposeValue])[] => [
  [`plain # it's${end}`, "plain"],
  [`"one${inside}two"${end}`, `one${foldedAs(inside)}two`],
  [`'it''${inside}s'${end}`, `it'${foldedAs(inside)}s`],
  [`"say \\"${inside}x\\"" # "${end}`, `say "${foldedAs(inside)}x"`],
  [`[a${inside}b,${inside}"c"]${end}`, [`a${foldedAs(inside)}b`, "c"]],
  [
    `{a: b,${inside}c: 'd${inside}e'}${end}`,
    { a: "b", c: `d${foldedAs(inside)}e` },
  ],
  [`[a, # [it's${end} b]${end}`, ["a", "b"]],
  [`|\r  one "\r  two [\r`, 'one "\ntwo [\n'],
  [`${end}  - "a${inside}b"${end}  - c${end}`, [`a${foldedAs(inside)}b`, "c"]],
];

test("reads any mix of line breaks inside and behind values as go-yaml does", () => {
  let state = 5;

  const draw = <Item>(items: readonly Item[]): Item | undefined => {
    state = (state * 48_271) % 2_147_483_647;

    return items[state % items.length];
  };

  const breaks = BREAKS.map(([, lineBreak]) => lineBreak);

  for (let round = 0; round < 500; round += 1) {
    const values = new Map<string, ComposeValue>();
    let yaml = "";

    for (let index = 0; index < 6; index += 1) {
      const inside = draw(breaks) ?? "\n";
      const end = draw([...breaks, "\n"]) ?? "\n";
      const [written, value] = draw(settingsWith(inside, end)) ?? ["", null];

      yaml += `x-${index}: ${written}`;
      values.set(`x-${index}`, value);
    }

    expect(parseCompose(yaml, FILE)).toEqual(Object.fromEntries(values));
  }
});

// The values are those `docker compose config` 2.40.3 prints.
test.each([
  ["a\rb", "a b"],
  ["a\u0085b", "a b"],
  ["a\u2028b", "a\u2028b"],
  ["a\u2029b", "a\u2029b"],
])("reads the quoted value %j as %j", (written, value) => {
  expect(parseCompose(`x-a: "${written}"\n`, FILE)).toEqual({ "x-a": value });
  expect(parseCompose(`x-a: '${written}'\n`, FILE)).toEqual({ "x-a": value });
  expect(parseCompose(`x-a: [${written}]\n`, FILE)).toEqual({
    "x-a": [value],
  });
});

// Each pair of files is one file to Compose, and an editor may add or drop
// what they differ in when it saves.
test.each([
  ["a list", "services:\n  web:\n    cap_add:\n      - ALL"],
  ["a quoted value", 'services:\n  web:\n    privileged: "true"'],
  ["a flow mapping", "services: {web: {privileged: true}}"],
])("a carriage return after %s changes nothing", (_name, yaml) => {
  expect(verdictOf(`${yaml}\r`)).toEqual(verdictOf(`${yaml}\n`));
});

test.each([
  [
    "an indented mapping",
    "  name: app\n  services:\n    web:\n      privileged: true\n",
  ],
  ["a flow mapping", "{services: {web: {privileged: true}}}\n"],
  ["a comment", "# note\nservices:\n  web:\n    privileged: true\n"],
  [
    "an ignore comment",
    "# docker-doctor-ignore-file no-privileged-service\nservices:\n  web:\n    privileged: true\n",
  ],
])("a byte order mark before %s changes nothing", (_name, yaml) => {
  expect(verdictOf(`\uFEFF${yaml}`)).toEqual(verdictOf(yaml));
});

// With CRLF, a carriage return is a part of the line break.
test.each([">-", "|-", ">", "|"])(
  "reads a %s block with CRLF as with LF",
  (header) => {
    const yaml = `x-a: ${header}\n  one\n  two\n\n  three\nx-b: "four\n  five"\n`;

    expect(parseCompose(yaml.replaceAll("\n", "\r\n"), FILE)).toEqual(
      parseCompose(yaml, FILE)
    );
  }
);

// All of it is one line in an editor.
test("reads many comments between carriage returns in linear time", () => {
  const count = 80_000;
  const yaml = "\r".repeat(count) + "#\r".repeat(count);
  const start = cpuNow();

  readComposeIgnores(yaml);

  expect(cpuNow() - start).toBeLessThan(3000);
}, 60_000);

// Compose reads 20,001 lines here. An editor shows one.
test("names the first of 20,000 mistakes in one line in linear time", () => {
  const yaml = `services:\n  web:\n    image: a\nx-a:${"\r  k: @".repeat(20_000)}\n`;
  const start = cpuNow();

  expect(() => parseCompose(yaml, FILE)).toThrow(
    "Plain value cannot start with reserved character @ at line 4, column 11"
  );
  expect(cpuNow() - start).toBeLessThan(5000);
}, 60_000);

test("names the line of a mistake whose text goes on in the next line", () => {
  expect(() => parseCompose('a: b\nc: "\\u12\n  34"\n', FILE)).toThrow(
    "Invalid escape sequence at line 2, column 5"
  );
});

// What each line break stands in is known once those before it are.
const closingLate = (count: number): string =>
  `x-a:\n${'  - "a\r" # it\'s\r'.repeat(count)}`;

test("refuses a file with too many quotes that close behind a line break", () => {
  expect(parseCompose(closingLate(4), FILE)).toEqual({
    "x-a": ["a ", "a ", "a ", "a "],
  });
  expect(() => parseCompose(closingLate(40), FILE)).toThrow(ParseError);
});

test("reads 20,000 such quotes in linear time", () => {
  const yaml = closingLate(20_000);
  const start = cpuNow();

  readComposeIgnores(yaml);

  expect(cpuNow() - start).toBeLessThan(5000);
}, 60_000);

// go-yaml 4.0.0 reads each of them. A tab in front of a key stays an error.
test.each(["x-a:\n\t", "x-a:\n \t ", "x-a:\n  - b:\n\t"])(
  "%j reads the same as with a newline at the end",
  (yaml) => {
    expect(parseCompose(yaml, FILE)).toEqual(parseCompose(`${yaml}\n`, FILE));
    expect(() => parseCompose(`${yaml}b: 1`, FILE)).toThrow(ParseError);
  }
);
