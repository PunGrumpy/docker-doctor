import { describe, expect, test } from "bun:test";

import { isForegroundInPs, isForegroundInStat } from "../src/foreground";

// Process 40 in group 40, with what the terminal has in the foreground.
const stat = (foreground: number, name = "node"): string =>
  `40 (${name}) S 7 40 7 34816 ${foreground} 4194304 1 0 0 0`;

describe("isForegroundInStat", () => {
  test.each([
    ["its own group is in the foreground", stat(40), true],
    ["another group is", stat(7), false],
    ["the group is outside of the container", stat(0), false],
    ["there is no terminal to be stopped by", stat(-1), true],
    ["the name looks like fields", stat(7, "a) S 1 7 7 7 7 (b"), false],
    ["the text is empty", "", null],
  ])("%s", (_name, text, expected) => {
    expect(isForegroundInStat(text)).toBe(expected);
  });
});

describe("isForegroundInPs", () => {
  test.each([
    ["S+   ttys003\n", true],
    ["R+   pts/1\n", true],
    ["S    ttys003\n", false],
    ["Ss   ??\n", true],
    ["Ss   ?\n", true],
    ["", null],
  ])("%j is %p", (output, expected) => {
    expect(isForegroundInPs(output)).toBe(expected);
  });
});
