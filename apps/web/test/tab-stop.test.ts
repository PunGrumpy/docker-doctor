/// <reference types="bun" />

import { expect, test } from "bun:test";

import { needsTabStop } from "../components/mdx/tab-stop";

interface Page {
  activeElement: object | null;
}

const getBox = (scrollWidth: number, hasFocus: boolean) => {
  const page: Page = { activeElement: null };
  const box = { clientWidth: 300, ownerDocument: page, scrollWidth };

  if (hasFocus) {
    page.activeElement = box;
  }

  return box;
};

test("a box is a tab stop only while its content is wider", () => {
  expect(needsTabStop(getBox(301, false))).toBe(true);
  expect(needsTabStop(getBox(300, false))).toBe(false);
});

test("a box that fits keeps its tab stop while it has focus", () => {
  expect(needsTabStop(getBox(300, true))).toBe(true);
});
