import { describe, expect, test } from "bun:test";

import {
  MARK_SIGN,
  markHidden,
  MEMO_LIMIT,
} from "../src/rules/finding-identity";
import { TextMemo } from "../src/text";

const countCalls = () => {
  const calls: string[] = [];

  return {
    calls,
    make: (text: string): number => {
      calls.push(text);

      return calls.length;
    },
  };
};

describe("what was made for a text before", () => {
  test("is not made again", () => {
    const memo = new TextMemo<number>(10);
    const { calls, make } = countCalls();

    expect([memo.get("ab", make), memo.get("ab", make)]).toEqual([1, 1]);
    expect(calls).toEqual(["ab"]);
  });

  test("is let go when the texts get longer than the limit", () => {
    const memo = new TextMemo<number>(10);
    const { calls, make } = countCalls();

    memo.get("abcdef", make);
    memo.get("ghijkl", make);
    memo.get("abcdef", make);

    expect(calls).toEqual(["abcdef", "ghijkl", "abcdef"]);
  });

  test("is kept again after it was let go", () => {
    const memo = new TextMemo<number>(10);
    const { calls, make } = countCalls();

    memo.get("abcdef", make);
    memo.get("ghijkl", make);
    memo.get("mn", make);
    memo.get("ghijkl", make);

    expect(calls).toEqual(["abcdef", "ghijkl", "mn"]);
  });

  test("is kept up to the limit", () => {
    const memo = new TextMemo<number>(10);
    const { calls, make } = countCalls();

    memo.get("abcde", make);
    memo.get("fghij", make);
    memo.get("abcde", make);

    expect(calls).toEqual(["abcde", "fghij"]);
  });
});

describe("the mark behind a hidden text", () => {
  const PIECE = 1_000_000;

  const texts = Array.from(
    { length: Math.ceil(MEMO_LIMIT / PIECE) + 2 },
    (_, at) => `${at}`.padEnd(PIECE, "a")
  );

  test("is the same for the same text", () => {
    expect(markHidden("***", "one text")).toBe(markHidden("***", "one text"));
    expect(markHidden("***", "one text")).toContain(MARK_SIGN);
  });

  // Other tests have taken numbers before, so a count that starts over gives none
  // twice here. It gives a smaller one.
  test("counts on for each text, also when more texts came than are kept", () => {
    const numbers = texts.map((text) =>
      Number(markHidden("***", text).split(MARK_SIGN)[1])
    );

    const steps = numbers.slice(1).map((number, at) => number - numbers[at]);

    expect(steps.every((step) => step > 0)).toBe(true);
  });
});
