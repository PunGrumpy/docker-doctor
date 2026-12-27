import { describe, expect, test } from "bun:test";

import { PromptClosedError } from "../src/prompt-closed-error";
import { askConfirm, askMultiSelect, askSelect } from "../src/prompts";
import { QuestionTerminal } from "../src/question-terminal";
import { createFakeTerminal, settle } from "./fake-terminal";
import type { FakeTerminal } from "./fake-terminal";

const ENTER = "\r";
const ESCAPE = "\u001B";
const BACKSPACE = "\u007F";
const UP = `${ESCAPE}[A`;
const DOWN = `${ESCAPE}[B`;
const PASTE_START = `${ESCAPE}[200~`;
const PASTE_END = `${ESCAPE}[201~`;

const PASTE_NOTICE = "Pasted text was dropped.";
const EARLY_NOTICE = "Keys that came too early were dropped.";

const UNTOUCHED = {
  cursorShown: true,
  marksPastes: false,
  rawMode: false,
};

type FakeOptions = Parameters<typeof createFakeTerminal>[0];

// The program has the terminal, and the probe is answered.
const start = async (options?: FakeOptions) => {
  const fake = createFakeTerminal(options);
  const terminal = new QuestionTerminal(fake.io);
  await fake.readAll();

  return { fake, terminal };
};

const NOT_YET = "no answer yet";

interface Followed<T> {
  value: Error | T | typeof NOT_YET;
}

// Keeps what a question came to, so a test can look before it is answered.
const follow = <T>(promise: Promise<T>): Followed<T> => {
  const result: Followed<T> = { value: NOT_YET };

  const wait = async (): Promise<void> => {
    try {
      result.value = await promise;
    } catch (error: unknown) {
      result.value = error instanceof Error ? error : new Error(String(error));
    }
  };

  void wait();

  return result;
};

const openConfirm = async (options?: FakeOptions, question = "Launch?") => {
  const { fake, terminal } = await start(options);
  const answer = follow(askConfirm(question, terminal));
  await fake.readAll();

  return { answer, fake, terminal };
};

const openMenu = async (options?: FakeOptions) => {
  const { fake, terminal } = await start(options);

  const answer = follow(
    askSelect("Next?", ["First", "Second", "Skip"], terminal)
  );

  await fake.readAll();

  return { answer, fake, terminal };
};

const AGENTS = [
  { label: "Alpha", selected: true },
  { label: "Beta", selected: false },
  { label: "Gamma", selected: false },
];

const openAgents = async (options?: FakeOptions) => {
  const { fake, terminal } = await start(options);
  const answer = follow(askMultiSelect("Agents?", AGENTS, terminal));
  await fake.readAll();

  return { answer, fake, terminal };
};

describe("answering a question", () => {
  test.each([
    [["y", ENTER], true],
    [["Y", ENTER], true],
    [["n", "y", ENTER], true],
    [["y", "y", ENTER], true],
    [["x", BACKSPACE, "y", ENTER], true],
    [["y", "n", ENTER], false],
    [["y", BACKSPACE, ENTER], false],
    [["y", ESCAPE], false],
    [["y", `${ESCAPE}[3~`], false],
    [[ENTER], false],
    [[ESCAPE], false],
  ])("a yes or no question takes %j as %p", async (keys, expected) => {
    const { answer, fake } = await openConfirm();

    await fake.hit(...keys);

    expect(answer.value).toBe(expected);
  });

  test.each([
    [[ENTER], 0],
    [["j", ENTER], 1],
    [[DOWN, ENTER], 1],
    [["k", ENTER], 2],
    [[UP, UP, ENTER], 1],
    [[ESCAPE], 2],
  ])("a menu takes %j as option %p", async (keys, expected) => {
    const { answer, fake } = await openMenu();

    await fake.hit(...keys);

    expect(answer.value).toBe(expected);
  });

  test.each([
    [[ENTER], [0]],
    [[" ", "j", " ", ENTER], [1]],
    [
      [UP, " ", ENTER],
      [0, 2],
    ],
    [[ESCAPE], []],
  ])("the agent list takes %j as %j", async (keys, expected) => {
    const { answer, fake } = await openAgents();

    await fake.hit(...keys);

    expect(answer.value).toEqual(expected);
  });

  test("shows the answer in place of the options", async () => {
    const { fake } = await openConfirm();

    await fake.hit("y");

    expect(fake.screen()).toBe("  ✔ Launch?\n❯ Yes\n  No");

    await fake.hit(ENTER);

    expect(fake.screen()).toBe("  ✔ Launch? › Yes");
  });

  test("the terminal is as it was once it is given back", async () => {
    const { fake, terminal } = await openConfirm();

    expect(fake.state).toMatchObject({
      cursorShown: false,
      marksPastes: true,
      rawMode: true,
    });

    await fake.hit(ENTER);
    await terminal.close();

    expect(fake.state).toMatchObject(UNTOUCHED);
    expect(fake.listeners()).toBe(0);
  });
});

const YES_LINES = "yes\ryou may copy this\ry\r";

// Sends a paste in pieces, with time to answer after each. With `atOnce`
// keys left, the rest comes in one piece.
const arrive = async (
  fake: FakeTerminal,
  text: string,
  size: number
): Promise<void> => {
  if (text !== "") {
    fake.receivePaste(text.slice(0, size));
    await fake.readAll();
    await arrive(fake, text.slice(size), size);
  }
};

describe("1. a paste that starts before the question", () => {
  test.each([1, 7, 1400])(
    "with marks, in pieces of %i, answers nothing",
    async (size) => {
      const { fake, terminal } = await start();
      const text = `${PASTE_START}${YES_LINES.repeat(size === 1 ? 3 : 200)}${PASTE_END}`;
      const half = text.length / 2;

      await arrive(fake, text.slice(0, half), size);
      const answer = follow(askConfirm("Launch?", terminal));
      await arrive(fake, text.slice(half), size);

      expect(answer.value).toBe(NOT_YET);

      await fake.hit("y", ENTER);

      expect(answer.value).toBe(true);
    }
  );

  test("without marks, in pieces with a gap, answers nothing", async () => {
    const { fake, terminal } = await start({ marksPastes: false });

    await arrive(fake, YES_LINES.repeat(100), 1400);
    const answer = follow(askConfirm("Launch?", terminal));
    await arrive(fake, YES_LINES.repeat(100), 1400);

    expect(answer.value).toBe(NOT_YET);
  });

  test("a last piece of one Enter takes the choice that does nothing", async () => {
    const menu = await openMenu({ marksPastes: false });
    await arrive(menu.fake, `${YES_LINES}\r`, YES_LINES.length);

    expect(menu.answer.value).toBe(2);

    const agents = await openAgents({ marksPastes: false });
    await arrive(agents.fake, `${YES_LINES}\r`, YES_LINES.length);

    expect(agents.answer.value).toEqual([]);
  });

  test("an answer between the parts of the end mark does not leave it open", async () => {
    const { answer, fake } = await openConfirm();
    await arrive(fake, `${PASTE_START}y`, 7);
    await arrive(fake, `${ESCAPE}[${ESCAPE}[1;1R201~`, 1);
    await fake.hit("y", ENTER);

    expect(answer.value).toBe(true);
  });

  test.each([
    [
      "Enter",
      (keys: FakeTerminal) => {
        keys.press(ENTER);
      },
    ],
    [
      "a paste",
      (keys: FakeTerminal) => {
        keys.paste("git push\r");
      },
    ],
  ])("after %s, lists start from what does nothing", async (_name, send) => {
    const menu = await start();
    send(menu.fake);
    await menu.fake.readAll();
    const choice = follow(askSelect("Next?", ["First", "Skip"], menu.terminal));
    await menu.fake.readAll();
    await menu.fake.hit(ENTER);

    expect(choice.value).toBe(1);

    const list = await start();
    send(list.fake);
    await list.fake.readAll();
    const agents = follow(askMultiSelect("Agents?", AGENTS, list.terminal));
    await list.fake.readAll();
    await list.fake.hit(ENTER);

    expect(agents.value).toEqual([]);
  });

  test("an answer to the query in the middle of the paste is asked for again", async () => {
    const { fake, terminal } = await start();

    fake.receivePaste(`${PASTE_START}y\r`);
    await fake.readAll();
    const answer = follow(askConfirm("Launch?", terminal));
    await fake.readAll();
    fake.receivePaste(`y\r${PASTE_END}`);
    await fake.readAll();
    await fake.hit("y", ENTER);

    expect(answer.value).toBe(true);
  });
});

describe("2. keys from before the question", () => {
  test.each([
    ["the two in one read", [2]],
    ["one read each", [1, 1]],
  ])(
    "read after it is drawn, they answer nothing: %s",
    async (_name, reads) => {
      const { fake, terminal } = await start();

      // The machine is busy: the keys wait, and the question is drawn first.
      fake.press("y");
      fake.press(ENTER);
      const answer = follow(askConfirm("Launch?", terminal));
      await settle();

      for (const size of reads) {
        fake.read(size);
      }

      await fake.readAll();

      expect(answer.value).toBe(NOT_YET);
      expect(fake.screen()).toContain(EARLY_NOTICE);

      await fake.hit("y", ENTER);

      expect(answer.value).toBe(true);
    }
  );

  test("Enter from before the question does not say no to it", async () => {
    const { fake, terminal } = await start();

    fake.press(ENTER);
    const answer = follow(askConfirm("Launch?", terminal));
    await fake.readAll(1);

    expect(answer.value).toBe(NOT_YET);
  });

  test("Enter from before the agent list installs nothing", async () => {
    const { fake, terminal } = await start();

    fake.press(ENTER);
    const answer = follow(askMultiSelect("Agents?", AGENTS, terminal));
    await fake.readAll(1);

    expect(answer.value).toBe(NOT_YET);

    await fake.hit(ENTER);

    expect(answer.value).toEqual([]);
  });

  test("what counts is when the terminal drew the question", async () => {
    const { fake, terminal } = await start();

    fake.state.holdsOutput = true;
    const answer = follow(askConfirm("Launch?", terminal));
    await settle();
    await fake.hit("y", ENTER);

    expect(answer.value).toBe(NOT_YET);

    fake.showHeld();
    await fake.readAll();
    await fake.hit("y", ENTER);

    expect(answer.value).toBe(true);
  });

  test("Enter from before Yes was on screen does not confirm it", async () => {
    const { answer, fake } = await openConfirm();

    fake.press("y");
    fake.press(ENTER);
    await fake.readAll(1);

    expect(answer.value).toBe(NOT_YET);
    expect(fake.screen()).toContain(EARLY_NOTICE);
    expect(fake.screen()).toContain("❯ No");

    await fake.hit("y", ENTER);

    expect(answer.value).toBe(true);
  });

  test("a terminal that does not answer gets no question", async () => {
    const fake = createFakeTerminal({ answersQueries: false });
    const terminal = new QuestionTerminal(fake.io);
    const answer = follow(askConfirm("Launch?", terminal));

    await fake.hit("y", ENTER);

    expect(answer.value).toBe(NOT_YET);

    await fake.silence();

    expect(answer.value).toBeInstanceOf(PromptClosedError);
    expect(fake.screen()).not.toContain("Launch?");
  });

  test("a silent moment is no answer when the terminal is only slow", async () => {
    const fake = createFakeTerminal();
    fake.state.holdsOutput = true;
    const terminal = new QuestionTerminal(fake.io);
    fake.showHeld();
    fake.press("y");
    fake.press(ENTER);
    const answer = follow(askConfirm("Launch?", terminal));
    await fake.readAll();

    expect(answer.value).toBe(NOT_YET);
    expect(fake.screen()).toContain(EARLY_NOTICE);
  });
});

describe("3. a typed no", () => {
  test("y, Escape, n, Enter says no", async () => {
    const { answer, fake } = await openConfirm();

    await fake.hit("y", ESCAPE);

    expect(answer.value).toBe(false);
    expect(fake.screen()).toEndWith("› No");
  });

  test.each([`${ESCAPE}n`, `${ESCAPE}y`, `${ESCAPE}${ESCAPE}`])(
    "%j in one read says no",
    async (keys) => {
      const { answer, fake } = await openConfirm();

      await fake.hit("y", keys);

      expect(answer.value).toBe(false);
    }
  );

  test("the start of a sequence that never ends does not get in the way", async () => {
    const { answer, fake } = await openConfirm();

    await fake.hit("y", `${ESCAPE}[`, "y");

    expect(answer.value).toBe(false);
  });

  test("the mark of a paste, cut after Escape, is still seen", async () => {
    const { fake, terminal } = await openMenu();

    fake.receivePaste(`${PASTE_START}y\ry\r${PASTE_END}`);
    await fake.readAll(1);
    const next = follow(askConfirm("Launch?", terminal));
    await fake.readAll();

    expect(next.value).toBe(NOT_YET);
  });
});

describe("5. text pasted on a terminal without marks", () => {
  const TEXTS = ["git push\r", "hello\r", "why\r", "y\r", "y\ry\r", "any\r"];

  test.each(TEXTS)("%j in one read answers nothing", async (text) => {
    const { answer, fake } = await openConfirm({ marksPastes: false });

    fake.paste(text);
    await fake.readAll();

    expect(answer.value).toBe(NOT_YET);
    expect(fake.screen()).toContain(PASTE_NOTICE);
    expect(fake.screen()).toContain("❯ No");
  });

  test.each(TEXTS)("%j cut into single keys never says yes", async (text) => {
    const { answer, fake } = await openConfirm({ marksPastes: false });

    fake.paste(text);
    await fake.readAll(1);

    expect(answer.value).toBe(NOT_YET);
    expect(fake.screen()).toContain("❯ No");
  });

  test.each(["git push\r", "why\r", "any\r", "yes\r"])(
    "%j never says yes, even one slow key at a time",
    async (text) => {
      const { answer, fake } = await openConfirm({ marksPastes: false });

      await arrive(fake, text, 1);

      expect(answer.value).toBe(NOT_YET);
    }
  );

  test("the end of a word is no yes when its start came in one read", async () => {
    const { answer, fake } = await openConfirm({ marksPastes: false });

    fake.paste("wh");
    await fake.readAll();
    await arrive(fake, "y\r", 1);

    expect(answer.value).toBe(NOT_YET);
  });
});

test("Enter with more behind it is a paste, even when it is read alone", async () => {
  const menu = await openMenu({ marksPastes: false });

  menu.fake.paste("\r\r");
  await menu.fake.readAll(1);

  expect(menu.answer.value).toBe(NOT_YET);
  expect(menu.fake.screen()).toContain("❯ Skip");

  const { answer, fake } = await openConfirm({ marksPastes: false });
  await fake.hit("y");
  fake.paste("\rgit push\r");
  await fake.readAll(1);

  expect(answer.value).toBe(NOT_YET);
  expect(fake.screen()).toContain("❯ No");
});

describe("6. a terminal that is not in the state it was put in", () => {
  test("says why a paste did nothing, and asks on", async () => {
    const { answer, fake } = await openConfirm();

    fake.paste("y\r");
    await fake.readAll();
    fake.paste("y\r");
    await fake.readAll();

    expect(fake.screen()).toBe(
      "  ✔ Launch?\n  Pasted text was dropped. Press one key at a time.\n  Yes\n❯ No"
    );

    await fake.hit("y");

    expect(fake.screen()).toBe("  ✔ Launch?\n❯ Yes\n  No");

    await fake.hit(ENTER);

    expect(answer.value).toBe(true);
  });

  test.each(["SIGTSTP", "SIGCONT"] as const)(
    "%s and fg take the terminal back and ask again",
    async (signal) => {
      const { answer, fake } = await openConfirm();
      await fake.hit("y");

      if (signal === "SIGCONT") {
        fake.shellTakesOver();
      }

      fake.signal(signal);
      await fake.readAll();

      expect(fake.state).toMatchObject({ marksPastes: true, rawMode: true });

      fake.paste("y\r");
      await fake.readAll();
      await fake.hit(ENTER);

      expect(answer.value).toBe(false);
    }
  );

  test("Ctrl-Z stops the program, with the terminal given back", async () => {
    const { fake } = await openConfirm();
    const states: object[] = [];
    const { kill } = fake.io.host;

    fake.io.host.kill = (pid, signal) => {
      states.push({ ...fake.state, pid, signal });
      kill(pid, signal);
    };

    await fake.hit("\u001A");

    expect(states).toMatchObject([
      { pid: 0, signal: "SIGTSTP" },
      { ...UNTOUCHED, pid: 1, signal: "SIGTSTP" },
    ]);
    expect(fake.state.rawMode).toBe(true);
  });

  test("a paste that a stop cut off does not keep the person out", async () => {
    const { answer, fake } = await openConfirm();

    await arrive(fake, `${PASTE_START}git`, 100);
    fake.shellTakesOver();
    fake.signal("SIGCONT");
    await fake.readAll();
    await fake.hit("y", ENTER);

    expect(answer.value).toBe(true);
  });

  test("Enter as a line feed does not answer, and raw mode comes back", async () => {
    const { answer, fake } = await openMenu();

    fake.state.rawMode = false;
    await fake.hit(ENTER);

    expect(answer.value).toBe(NOT_YET);
    expect(fake.state.rawMode).toBe(true);

    await fake.hit(UP, ENTER);

    expect(answer.value).toBe(1);
  });

  test("Ctrl-\\ quits as it does outside raw mode", async () => {
    const { fake } = await openConfirm();
    let quits = 0;
    fake.io.host.on("SIGQUIT", () => {
      quits += 1;
    });

    await fake.hit("\u001C");

    expect(quits).toBe(1);
  });

  test("a stop by a signal gives the terminal back", async () => {
    const { fake } = await openConfirm();

    fake.signal("SIGTERM");

    expect(fake.state).toMatchObject({ ...UNTOUCHED, exitCode: 143 });
  });
});

describe("7. keys that only move", () => {
  test.each([UP, DOWN, `${ESCAPE}[C`, `${ESCAPE}[D`, "h", "j", "k", "l"])(
    "%j never leads to Yes",
    async (key) => {
      const { answer, fake } = await openConfirm();

      await fake.hit(key);

      expect(fake.screen()).toContain("❯ No");

      await fake.hit(ENTER);

      expect(answer.value).not.toBe(true);

      await fake.hit("y", key, ENTER);

      expect(answer.value).not.toBe(true);
    }
  );
});

describe("no answer", () => {
  test("Ctrl-C gives the terminal back and exits, also in a paste that never closes", async () => {
    const { answer, fake } = await openConfirm();

    fake.receivePaste(`${PASTE_START}y\r`);
    await fake.readAll();
    await fake.hit("\u0003");

    expect(answer.value).toBeInstanceOf(PromptClosedError);
    expect(fake.state).toMatchObject({ ...UNTOUCHED, exitCode: 130 });
  });

  test("Ctrl-C counts before a question", async () => {
    const { fake } = await start();

    await fake.hit("\u0003");

    expect(fake.state).toMatchObject({ ...UNTOUCHED, exitCode: 130 });
  });

  test("Ctrl-D is no answer, and neither is a closed input", async () => {
    const pressed = await openAgents();
    await pressed.fake.hit("\u0004");

    expect(pressed.answer.value).toBeInstanceOf(PromptClosedError);

    const closed = await openAgents();
    closed.fake.close();
    await settle();

    expect(closed.answer.value).toBeInstanceOf(PromptClosedError);
  });

  test("the last answers are read before the terminal is given back", async () => {
    const { fake, terminal } = await openConfirm();
    fake.state.holdsOutput = true;
    await fake.hit("n", ENTER);
    let isClosed = false;

    const close = async (): Promise<void> => {
      await terminal.close();
      isClosed = true;
    };

    void close();
    await settle();

    expect(isClosed).toBe(false);

    fake.showHeld();
    await fake.readAll();

    expect(isClosed).toBe(true);
    expect(fake.state).toMatchObject(UNTOUCHED);
  });
});

const LONG_QUESTION =
  "Launch claude in /home/someone/projects/a-long-company-name? It will edit files without asking.";

const count = (text: string, part: string): number =>
  text.split(part).length - 1;

describe("drawing", () => {
  test("a question wider than the terminal is drawn once", async () => {
    const { fake } = await openConfirm({ columns: 30 }, LONG_QUESTION);

    await fake.hit("j", "j", "y", "n", ENTER, ENTER);

    const screen = fake.screen().replaceAll("\n", "");

    expect(count(screen, "Launch claude")).toBe(1);
    expect(screen).toEndWith("› No");
  });

  test("options and notices wider than the terminal do not wrap", async () => {
    const { fake, terminal } = await start({ columns: 20 });
    follow(askSelect("Next?", ["Copy prompt to clipboard", "Skip"], terminal));
    await fake.readAll();
    await fake.hit("j", "j");

    expect(fake.screen()).toBe("  ✔ Next?\n❯ Copy prompt to …\n  Skip");

    fake.paste("y");
    await fake.readAll();

    expect(fake.screen()).toBe(
      "  ✔ Next?\n  Pasted text was …\n  Copy prompt to …\n❯ Skip"
    );
  });
});
