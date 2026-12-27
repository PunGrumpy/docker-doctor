import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";

import {
  askConfirm,
  askMultiSelect,
  askSelect,
  discardPendingInput,
  PromptClosedError,
} from "../src/prompts";
import type { PromptInput, PromptIO } from "../src/prompts";
import { HIDE_CURSOR, SHOW_CURSOR } from "../src/terminal-control";
import { createFakeTerminal } from "./fake-terminal";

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

const LONG_QUESTION =
  "Launch claude in /home/someone/projects/a-long-company-name? It will edit files without asking.";

const count = (text: string, part: string): number =>
  text.split(part).length - 1;

const rejection = async (promise: Promise<unknown>): Promise<Error | null> => {
  try {
    await promise;

    return null;
  } catch (error: unknown) {
    return error instanceof Error ? error : null;
  }
};

// The fewest events with which a bot broke a question. See prompt-bots.test.ts.
describe("what the bots found", () => {
  test.each([
    ["on its own", ["\u001B[200~y\r\u001B[201~"]],
    ["after a press of Escape", ["\u001B\u001B", "\u001B[200~y\r\u001B[201~"]],
    [
      "with its marks split between reads",
      ["\u001B[20", "0~y\r\u001B[2", "01~"],
    ],
  ])("a paste answers nothing, %s", async (_name, reads) => {
    const terminal = createFakeTerminal(80);
    const pending = askConfirm("Launch?", false, terminal.io);

    for (const read of reads) {
      terminal.stream.write(read);
    }

    terminal.type("\r");

    expect(await pending).toBe(false);
  });

  test("typing after a paste still answers", async () => {
    const terminal = createFakeTerminal(80);
    const pending = askConfirm("Launch?", false, terminal.io);

    terminal.paste("n\r");
    terminal.type("y\r");

    expect(await pending).toBe(true);
  });

  test("Ctrl-C ends a paste that never closes", async () => {
    const terminal = createFakeTerminal(80);
    const pending = askConfirm("Launch?", false, terminal.io);

    terminal.stream.write("\u001B[200~y\r");
    await Bun.sleep(1);
    terminal.type("\u0003");

    expect(await rejection(pending)).toEqual(new PromptClosedError("Ctrl-C"));
    expect(terminal.state.rawMode).toBe(false);
  });

  test.each([
    ["the input ends", ""],
    ["Ctrl-D is pressed", "\u0004"],
  ])("no answer is not an answer when %s", async (_name, keys) => {
    const terminal = createFakeTerminal(80);

    const pending = askMultiSelect(
      "Agents?",
      [{ label: "Alpha", selected: true }],
      terminal.io
    );

    terminal.type(keys);
    terminal.close();

    expect(await rejection(pending)).toBeInstanceOf(PromptClosedError);
    expect(terminal.state).toMatchObject({
      cursorShown: true,
      marksPastes: false,
      rawMode: false,
    });
  });

  test("a question wider than the terminal is drawn once", async () => {
    const terminal = createFakeTerminal(30);
    const pending = askConfirm(LONG_QUESTION, false, terminal.io);

    terminal.type("jjjj\r");
    await pending;

    const screen = terminal.screen().replaceAll("\n", "");

    expect(count(screen, "Launch claude")).toBe(1);
    expect(screen).toEndWith("› No");
  });

  test("options wider than the terminal do not wrap", async () => {
    const terminal = createFakeTerminal(20);

    const pending = askSelect(
      "Next?",
      ["Copy prompt to clipboard", "Skip"],
      0,
      terminal.io
    );

    terminal.type("jj");
    await Bun.sleep(1);

    expect(terminal.screen()).toBe("  ✔ Next?\n❯ Copy prompt to …\n  Skip");

    terminal.type("\r");
    await pending;
  });
});

describe("input from before the question", () => {
  test("is thrown away", async () => {
    const terminal = createFakeTerminal(80);

    terminal.type("y\r");
    await discardPendingInput(terminal.io);
    const pending = askConfirm("Launch?", false, terminal.io);
    terminal.type("\r");

    expect(await pending).toBe(false);
  });

  test("still interrupts when it is Ctrl-C", async () => {
    const terminal = createFakeTerminal(80);

    terminal.type("\u0003");

    expect(await rejection(discardPendingInput(terminal.io))).toEqual(
      new PromptClosedError("Ctrl-C")
    );
    expect(terminal.state.rawMode).toBe(false);
  });
});
