import { expect, test } from "bun:test";

import { getSharePath } from "../apps/web/lib/score";

test("a shared score page names its own score as the canonical path", () => {
  expect(getSharePath({ e: "3", s: "40", w: "5" })).toBe("/share?s=40&e=3&w=5");
});

test("missing or unparseable values name the score the page renders", () => {
  expect(getSharePath({})).toBe("/share?s=100&e=0&w=0");
  expect(getSharePath({ e: "-2", s: "abc", w: "7.9" })).toBe(
    "/share?s=100&e=0&w=7"
  );
  expect(getSharePath({ s: "250" })).toBe("/share?s=100&e=0&w=0");
});

test("query parameters other than s, e and w never reach the path", () => {
  const params = { e: "1", s: "60", utm_source: "linkedin", w: "2" };

  expect(getSharePath(params)).toBe("/share?s=60&e=1&w=2");
});
