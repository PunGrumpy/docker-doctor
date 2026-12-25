import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import { askConfirm, askMultiSelect, askSelect } from "../src/prompts";
import type { PromptInput, PromptIO } from "../src/prompts";
import { HIDE_CURSOR, SHOW_CURSOR } from "../src/terminal-control";

const createHarness = (isTTY: boolean) => {
  const stream = new PassThrough();
  const rawModeCalls: boolean[] = [];
  const chunks: string[] = [];
  let interrupted = 0;

  const input: PromptInput = Object.assign(stream, {
    isTTY,
    setRawMode: (mode: boolean) => {
      rawModeCalls.push(mode);
    },
  });

  const io: PromptIO = {
    input,
    onInterrupt: () => {
      interrupted += 1;
    },
    output: {
      write: (chunk: string) => {
        chunks.push(chunk);
      },
    },
  };

  return {
    getInterrupted: () => interrupted,
    io,
    output: () => chunks.join(""),
    rawModeCalls,
    send: (keys: string) => {
      stream.write(keys);
    },
    stream,
  };
};

describe("non-TTY prompt fallbacks", () => {
  test("askConfirm returns its default without touching the terminal", async () => {
    const harness = createHarness(false);

    expect(await askConfirm("Continue?", true, harness.io)).toBe(true);
    expect(await askConfirm("Continue?", false, harness.io)).toBe(false);
    expect(harness.rawModeCalls).toEqual([]);
    expect(harness.output()).toBe("");
  });

  test("askSelect returns its default index", async () => {
    const harness = createHarness(false);

    expect(await askSelect("Pick one", ["a", "b", "c"], 1, harness.io)).toBe(1);
    expect(harness.rawModeCalls).toEqual([]);
  });

  test("askMultiSelect returns initially selected indices", async () => {
    const harness = createHarness(false);

    const result = await askMultiSelect(
      "Pick many",
      [
        { label: "one", selected: true },
        { label: "two", selected: false },
        { label: "three", selected: true },
      ],
      harness.io
    );

    expect(result).toEqual([0, 2]);
    expect(harness.rawModeCalls).toEqual([]);
  });
});

describe("TTY interactive prompts", () => {
  test("askConfirm toggles with keys, submits on enter, and restores the terminal", async () => {
    const harness = createHarness(true);
    const pending = askConfirm("Proceed?", false, harness.io);

    harness.send("j\r");

    expect(await pending).toBe(true);
    expect(harness.rawModeCalls).toEqual([true, false]);
    expect(harness.output()).toContain(HIDE_CURSOR);
    expect(harness.output()).toContain(SHOW_CURSOR);
    expect(harness.stream.listenerCount("keypress")).toBe(0);
  });

  test("askConfirm handles explicit y and n keys", async () => {
    const harness = createHarness(true);
    const pending = askConfirm("Proceed?", true, harness.io);

    harness.send("nyn\r");

    expect(await pending).toBe(false);
  });

  test("askSelect wraps around with arrow and vim keys", async () => {
    const harness = createHarness(true);

    const pending = askSelect(
      "Next?",
      ["First", "Second", "Third"],
      0,
      harness.io
    );

    harness.send("k\r");

    expect(await pending).toBe(2);
    expect(harness.rawModeCalls).toEqual([true, false]);
    expect(harness.stream.listenerCount("keypress")).toBe(0);
  });

  test("askMultiSelect toggles items with space and submits on enter", async () => {
    const harness = createHarness(true);

    const pending = askMultiSelect(
      "Agents?",
      [
        { label: "Alpha", selected: true },
        { label: "Beta", selected: false },
        { label: "Gamma", selected: false },
      ],
      harness.io
    );

    harness.send(" j \r");

    expect(await pending).toEqual([1]);
    expect(harness.rawModeCalls).toEqual([true, false]);
    expect(harness.stream.listenerCount("keypress")).toBe(0);
  });

  test("Ctrl+C restores raw mode, shows the cursor, and invokes onInterrupt", async () => {
    const harness = createHarness(true);
    const pending = askConfirm("Proceed?", false, harness.io);

    harness.send("\u0003");
    await pending;

    expect(harness.getInterrupted()).toBe(1);
    expect(harness.rawModeCalls).toEqual([true, false]);
    expect(harness.output()).toContain(SHOW_CURSOR);
    expect(harness.output().endsWith("\n")).toBe(true);
    expect(harness.stream.listenerCount("keypress")).toBe(0);
  });
});
