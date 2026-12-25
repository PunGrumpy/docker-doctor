import { describe, expect, test } from "bun:test";

import type { Scope, Variable, Word } from "../src/parsers/expand-word";
import { expandWord, isKnown, toVariable } from "../src/parsers/expand-word";
import { leastCpuMilliseconds } from "./cpu-time";

const known = (text: string): Word => ({
  isEmpty: text === "",
  known: text.length,
  text,
});

const scopeOf = (values: Record<string, string>): Scope =>
  new Map(
    Object.entries(values).map(([name, value]) => [
      name,
      toVariable(known(value)),
    ])
  );

const SHELL = scopeOf({ NULL: "", PWD: "/home", SHELL: "bash" });

// From `envVarTest` and `TestProcessWithMatches` of BuildKit v0.35.2, in
// frontend/dockerfile/shell. Null is a word it fails on.
const SHELL_WORDS: [string, string | null][] = [
  ["hello", "hello"],
  ["he'll'o", "hello"],
  ["he'llo", null],
  [String.raw`he\'llo`, "he'llo"],
  [String.raw`he\\'llo`, null],
  [String.raw`abc\tdef`, "abctdef"],
  [String.raw`"abc\tdef"`, String.raw`abc\tdef`],
  [String.raw`"abc\\tdef"`, String.raw`abc\tdef`],
  [String.raw`'abc\tdef'`, String.raw`abc\tdef`],
  ["hello\\", "hello"],
  ["hello\\\\", "hello\\"],
  ['"hello', null],
  ['"hello\\"', null],
  [`"hel'lo"`, "hel'lo"],
  ["'hello\\'", "hello\\"],
  [`"''"`, "''"],
  ["$.", "$."],
  ["he$1x", "hex"],
  ["he$PWD", "he/home"],
  [String.raw`he\$PWD`, "he$PWD"],
  [String.raw`he\\$PWD`, String.raw`he\/home`],
  [String.raw`"he\$PWD"`, "he$PWD"],
  [String.raw`\${}aaa`, `\${}aaa`],
  [`he\${}`, null],
  [`he\${hi}xx`, "hexx"],
  [`he\${.}`, null],
  [`he\${XXX:-000}xx`, "he000xx"],
  [`he\${PWD:-000}xx`, "he/homexx"],
  [`he\${XXX:-\${PWD:-yyy}}xx`, "he/homexx"],
  [`he\${XXX:-\${YYY:-yyy}}xx`, "heyyyxx"],
  [`he\${XXX:YYY}`, null],
  [`he\${XXX?}`, null],
  [`he\${PWD?}`, "he/home"],
  [`he\${NULL?}`, "he"],
  [`he\${NULL:?}`, null],
  [`he\${PWD:+\${SHELL}}xx`, "hebashxx"],
  [`he\${XXX:+000}xx`, "hexx"],
  [`\${NULL-a}\${NULL:-b}\${NULL+c}\${NULL:+d}`, "bc"],
  [`'he\${XX}'`, `he\${XX}`],
  [`"he'$PWD'"`, "he'/home'"],
  [`he\${PWD`, null],
  [`he\${PWD:=000}xx`, null],
  [`he\${PWD:+\${PWD}:}xx`, "he/home:xx"],
  [`he\${XXX:-\\$PWD:}xx`, "he$PWD:xx"],
  [`he\${XXX:-\\\${PWD}z}xx`, `he\${PWDz}xx`],
  [`\${{aaa}`, null],
  [`\${aaa}}`, "}"],
  [`\${aaa:-bbb {foo}`, "bbb {foo"],
  [`\${:-bbb}`, null],
  [`\${1:-bbb}`, "bbb"],
  ["$001aaa", "aaa"],
  ["$@@@", "@@"],
  [`\${#:-bbb}`, "bbb"],
];

const PATTERN_WORDS: [string, Record<string, string>, string | null][] = [
  [
    String.raw`\${FOO#()[]{\}^$.\*\?|\\}`.slice(1),
    { FOO: String.raw`()[]{}^$.*?|\x` },
    "x",
  ],
  [`\${FOO%%\\**}`, { FOO: "xx**" }, "xx"],
  [`\${FOO#*x*y}`, { FOO: "xxyy" }, "y"],
  [`\${FOO#*}`, { FOO: "xxyy" }, "xxyy"],
  [`\${FOO#$BAR}`, { BAR: "x", FOO: "xxyy" }, "xyy"],
  [`\${FOO#}`, { FOO: "xxyy" }, "xxyy"],
  [`\${FOO##*x}`, { FOO: "xxyy" }, "yy"],
  [`\${FOO##}`, { FOO: "xxyy" }, "xxyy"],
  [`\${FOO#?\\?}`, { FOO: "???y" }, "?y"],
  [`\${FOO#"a\\b"}`, { FOO: String.raw`a\bc` }, "c"],
  [`\${FOO#'a\\b'}`, { FOO: String.raw`a\bc` }, "c"],
  [`\${FOO#a\\b}`, { FOO: String.raw`a\bc` }, null],
  [`\${FOO%x}`, { FOO: "xxyy" }, "xxyy"],
  [`\${FOO%-*}`, { FOO: "a-b-c" }, "a-b"],
  [`\${FOO%%-*}`, { FOO: "a-b-c" }, "a"],
  [`\${FOO%%\\**\\*}`, { FOO: "a***yy*" }, "a"],
  [`\${FOO:#}`, {}, null],
  [`\${FOO:%%}`, {}, null],
  [
    `\${FOO/$NEEDLE/.} - \${FOO//$NEEDLE/.}`,
    { FOO: "/foo*/*/*.txt", NEEDLE: String.raw`\*/` },
    "/foo.*/*.txt - /foo..*.txt",
  ],
  [
    `\${FOO/$NEEDLE/$TEXT} - \${FOO//$NEEDLE/$TEXT}`,
    { FOO: "/a/foo/b/c.txt", NEEDLE: "/?/", TEXT: "/" },
    "/foo/b/c.txt - /foo/c.txt",
  ],
  [`\${FOO//\\//\\/}`, { FOO: "/opt/foo.txt" }, String.raw`\/opt\/foo.txt`],
  [`\${FOO/$BAR/ww}`, { BAR: "", FOO: "xxyy" }, "wwxxyy"],
  [`\${FOO//*/z}`, { FOO: "xxyy" }, "z"],
  [`\${FOO//ww}`, { FOO: "xxyy" }, null],
  [`\${FOO///}`, { FOO: "xxyy" }, "xxyy"],
  [`\${FOO///}`, {}, ""],
];

const textOf = (word: string, scope: Scope, escapeCharacter = "\\") =>
  expandWord(word, scope, escapeCharacter)?.text ?? null;

describe("expandWord", () => {
  test.each(SHELL_WORDS)("reads %s as BuildKit does", (word, expected) => {
    expect(textOf(word, SHELL)).toBe(expected);
  });

  test.each(PATTERN_WORDS)(
    "applies the pattern of %s with %j",
    (word, values, expected) => {
      expect(textOf(word, scopeOf(values))).toBe(expected);
    }
  );

  test("reads a backslash as text when the escape character is a backtick", () => {
    expect(textOf("C:\\app`$PWD", SHELL, "`")).toBe("C:\\app$PWD");
  });
});

// `ARG NAME` without a default, and a variable such as TARGETARCH.
const PASSED: Variable = { state: "unset" };
const FILLED: Variable = { state: "set" };

const OPEN = new Map([
  ["FILLED", FILLED],
  ["PASSED", PASSED],
]);

describe("expandWord with a value that only a build knows", () => {
  test.each([
    ["root:$PASSED", 5],
    [`\${PASSED#x}`, 0],
    [`a\${FILLED/x/y}b`, 1],
    [`\${FILLED:-word}`, 0],
    [`\${PASSED:?message}`, 0],
  ])("keeps %s as written", (word, length) => {
    expect(expandWord(word, OPEN, "\\")).toMatchObject({
      known: length,
      text: word,
    });
  });

  test.each([
    [`\${PASSED:-word}`, "word"],
    [`\${PASSED-word}`, "word"],
    [`\${PASSED:+word}`, ""],
    [`\${FILLED:+word}`, "word"],
  ])("settles %s, which says what a plain build uses", (word, text) => {
    const read = expandWord(word, OPEN, "\\");

    expect(read?.text).toBe(text);
    expect(read !== null && isKnown(read)).toBe(true);
  });
});

describe("expandWord on a hostile word", () => {
  const SIZE = 50_000;
  const BUDGET_MS = 1000;
  const long = scopeOf({ A: "a".repeat(1000), B: "b".repeat(1000) });

  test.each([
    ["braces that never close", `\${a-`],
    ["values that repeat", "$A"],
    ["a pattern of wildcards", `\${A##*?*?*b}`],
    ["a replacement that grows", `\${A//?/$B}`],
    ["quotes", `"'"'`],
  ])("reads %s in linear time", (_name, part) => {
    const text = part.repeat(SIZE / part.length);

    expect(
      leastCpuMilliseconds(() => {
        expandWord(text, long, "\\");
      }, BUDGET_MS)
    ).toBeLessThan(BUDGET_MS);
  });
});
