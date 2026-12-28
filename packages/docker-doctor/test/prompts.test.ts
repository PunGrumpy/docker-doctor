import { describe, expect, test } from "bun:test";

import { PromptClosedError } from "../src/prompt-closed-error";
import { askConfirm, askMultiSelect, askSelect } from "../src/prompts";
import { QuestionTerminal } from "../src/question-terminal";
import { createFakeTerminal, replyFrom, settle } from "./fake-terminal";
import type { FakeTerminal } from "./fake-terminal";

const ENTER = "\r";
const ESCAPE = "\u001B";
const BACKSPACE = "\u007F";
const UP = `${ESCAPE}[A`;
const DOWN = `${ESCAPE}[B`;
const PASTE_START = `${ESCAPE}[200~`;
const PASTE_END = `${ESCAPE}[201~`;

const SEVERAL_NOTICE = "Several keys came at once and were dropped.";
const EARLY_NOTICE = "Keys that came too early were dropped.";

const HOW_TO_SAY_YES = "  To say yes, press y, then Enter after Yes is marked.";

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
  fake.exitThrough(terminal);
  await fake.readAll();

  return { fake, terminal };
};

// The first question is behind it, so each step from here on asks once.
const startAfterQuestion = async (options?: FakeOptions) => {
  const run = await start(options);
  void askConfirm("First?", run.terminal);
  await run.fake.readAll();
  await run.fake.hit(ENTER);

  return run;
};

// Runs before the command stops itself.
const onStop = ({ io }: FakeTerminal, listener: () => void): void => {
  const { stop } = io.host;

  io.host.stop = () => {
    listener();
    stop();
  };
};

// Whether the keys come as signals or as text.
const KEY_MODES: [string, FakeOptions][] = [
  ["sends signals", {}],
  ["is held raw by another program", { sendsSignals: false }],
  ["has no stty", { hasStty: false }],
];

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
    [["y", `${ESCAPE}[3~`, ENTER], false],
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

    expect(fake.screen()).toBe(
      "  ✔ Launch?\n❯ Yes\n  No\n  Yes is marked. Press Enter to confirm it."
    );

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
    const { fake, terminal } = await start();
    await arrive(fake, `${PASTE_START}y`, 7);
    fake.receivePaste(`${ESCAPE}[`);
    const answer = follow(askConfirm("Launch?", terminal));
    await settle();
    fake.receivePaste("201~");
    await fake.readAll(1);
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

  test.each([
    [
      "a yes or no question",
      async (terminal: QuestionTerminal) => await askConfirm("Next?", terminal),
    ],
    [
      "the menu",
      async (terminal: QuestionTerminal) =>
        await askSelect("Next?", ["First", "Skip"], terminal),
    ],
    [
      "the agent list",
      async (terminal: QuestionTerminal) =>
        await askMultiSelect("Next?", AGENTS, terminal),
    ],
  ])(
    "Enter from before %s was on screen does not answer it",
    async (_, ask) => {
      const { fake, terminal } = await startAfterQuestion();

      fake.state.holdsOutput = true;
      const answer = follow<unknown>(ask(terminal));
      await settle();
      await fake.hit(ENTER);

      expect(answer.value).toBe(NOT_YET);

      fake.showHeld();
      await fake.readAll();

      expect(answer.value).toBe(NOT_YET);
      expect(fake.screen()).toContain(EARLY_NOTICE);
    }
  );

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

    await fake.passTime(3000);

    expect(answer.value).toMatchObject({
      name: "PromptClosedError",
      notice: "The terminal did not answer, so no question was asked.",
    });
    expect(fake.screen()).not.toContain("Launch?");
  });

  test("keys that keep coming do not make that wait longer", async () => {
    const fake = createFakeTerminal({ answersQueries: false });
    const terminal = new QuestionTerminal(fake.io);
    const answer = follow(askConfirm("Launch?", terminal));

    await fake.hit("y");
    await fake.passTime(2000);
    await fake.hit("y", ENTER);
    await fake.passTime(1000);

    expect(answer.value).toBeInstanceOf(PromptClosedError);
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
    "%j in one read takes Yes back",
    async (keys) => {
      const { answer, fake } = await openConfirm();

      await fake.hit("y", keys, ENTER);

      expect(answer.value).toBe(false);
    }
  );

  test("the start of a sequence that never ends does not get in the way", async () => {
    const { answer, fake } = await openConfirm();

    await fake.hit("y", `${ESCAPE}[`, "y", ENTER);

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
    expect(fake.screen()).toContain(SEVERAL_NOTICE);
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
      `  ✔ Launch?\n  Pasted text was dropped. Press one key at a time.\n  Yes\n❯ No\n${HOW_TO_SAY_YES}`
    );

    await fake.hit("y");

    expect(fake.screen()).toBe(
      "  ✔ Launch?\n❯ Yes\n  No\n  Yes is marked. Press Enter to confirm it."
    );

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
    onStop(fake, () => {
      states.push({ ...fake.state });
    });

    await fake.hit("\u001A");

    expect(states).toMatchObject([{ ...UNTOUCHED, sendsSignals: true }]);
    expect(fake.state).toMatchObject({ rawMode: true, sendsSignals: true });
  });

  test.each([{ hasStty: false }, { sendsSignals: false }])(
    "Ctrl-Z is no key where it sends no signal: %j",
    async (options) => {
      const { answer, fake } = await openConfirm(options);
      let stops = 0;

      onStop(fake, () => {
        stops += 1;
      });

      await fake.hit("\u001A", "y", ENTER);

      expect(stops).toBe(0);
      expect(answer.value).toBe(true);
    }
  );

  // Ctrl-Z stopped npm, and the shell did not wait for the command.
  test("a shell that has the terminal at Ctrl-Z keeps its own mode", async () => {
    const { fake } = await openConfirm();
    let releases = 0;
    let stops = 0;

    fake.onRelease(() => {
      releases += 1;
    });
    onStop(fake, () => {
      stops += 1;
    });

    fake.state.isInForeground = false;
    fake.signal("SIGTSTP");
    await settle();

    expect({ releases, stops }).toEqual({ releases: 0, stops: 1 });
    expect(fake.state.wasStopped).toBe(false);
  });

  // A program around it stopped first, and `fg` came before it stopped itself.
  test("a command that already went on is not stopped again", async () => {
    const { answer, fake } = await openConfirm();
    let stops = 0;

    onStop(fake, () => {
      stops += 1;
    });
    fake.onRelease(() => {
      setImmediate(() => {
        fake.signal("SIGCONT");
      });
    });

    fake.signal("SIGTSTP");
    await fake.readAll();
    await fake.hit("y", ENTER);

    expect(stops).toBe(0);
    expect(answer.value).toBe(true);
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

  test("a command sent to the background leaves the terminal alone", async () => {
    const { answer, fake } = await openConfirm();
    fake.shellTakesOver();
    fake.state.isInForeground = false;
    fake.signal("SIGCONT");
    await fake.hit("y", ENTER);

    expect(answer.value).toBeInstanceOf(PromptClosedError);
    expect(fake.state.wasStopped).toBe(false);
    expect(fake.state.rawMode).toBe(false);
  });

  test.each(["\u001A", "\u001C"])(
    "%j is no key on a platform that cannot stop a process",
    async (key) => {
      const { answer, fake } = await openConfirm({ hasJobControl: false });

      await fake.hit(key);

      expect(answer.value).toBe(NOT_YET);

      await fake.hit("y", ENTER);

      expect(answer.value).toBe(true);
    }
  );

  test("a window that shrank while the command was stopped does no harm", async () => {
    const { answer, fake } = await openConfirm({ columns: 200, rows: 10 });
    fake.resizeUnseen(20);
    fake.signal("SIGCONT");
    await fake.readAll();
    await fake.hit("y", ENTER);

    expect(answer.value).toBe(true);
  });

  test("a reply that comes late, after fg, does no harm", async () => {
    const { answer, fake } = await openConfirm();
    fake.state.holdsOutput = true;
    await fake.hit("y");
    fake.signal("SIGCONT");
    fake.showHeld();
    await fake.readAll();
    await fake.hit("y", ENTER);

    expect(answer.value).toBe(true);
  });

  test("a stop by a signal gives the terminal back", async () => {
    const { fake } = await openConfirm();

    fake.signal("SIGTERM");
    await settle();

    expect(fake.state).toMatchObject({ ...UNTOUCHED, exitCode: 143 });
  });
});

test("Enter from before the question is back after fg does not answer it", async () => {
  const { answer, fake } = await openConfirm();
  fake.shellTakesOver();
  fake.state.holdsOutput = true;
  fake.signal("SIGCONT");
  await fake.hit(ENTER);

  expect(answer.value).toBe(NOT_YET);

  fake.showHeld();
  await fake.readAll();

  expect(fake.screen()).toContain(EARLY_NOTICE);

  await fake.hit("y", ENTER);

  expect(answer.value).toBe(true);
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

describe("keys that answer nothing", () => {
  const KEYS = [
    "\t",
    "\u0001",
    `${ESCAPE}[3~`,
    `${ESCAPE}[H`,
    `${ESCAPE}OP`,
    // Shift-F3, which looks like a reply.
    `${ESCAPE}[1;2R`,
    // The window lost the focus and got it back.
    `${ESCAPE}[O`,
    `${ESCAPE}[O${ESCAPE}[I`,
  ];

  test.each(
    KEYS.flatMap((key) =>
      [openConfirm, openMenu, openAgents].map((open) => [key, open] as const)
    )
  )("%j leaves the question of %p open", async (key, open) => {
    const { answer, fake } = await open();
    const before = fake.screen();

    await fake.hit(key, key);

    expect(answer.value).toBe(NOT_YET);
    expect(fake.screen()).toBe(before);
  });

  test.each(
    [`${ESCAPE}[D`, `${ESCAPE}[C`, BACKSPACE].flatMap((key) =>
      [openMenu, openAgents].map((open) => [key, open] as const)
    )
  )("%j has no meaning in the list of %p and no notice", async (key, open) => {
    const { answer, fake } = await open();
    const before = fake.screen();

    await fake.hit(key, key);

    expect(answer.value).toBe(NOT_YET);
    expect(fake.screen()).toBe(before);
  });

  test.each(KEYS)(
    "%j before a question is not a key too early",
    async (key) => {
      const { fake, terminal } = await startAfterQuestion();

      await fake.hit(key);
      fake.press(key);
      const answer = follow(askSelect("Next?", ["First", "Skip"], terminal));
      await fake.readAll();

      expect(fake.screen()).toEndWith("  ✔ Next?\n❯ First\n  Skip");

      await fake.hit(ENTER);

      expect(answer.value).toBe(0);
    }
  );

  test("one right after Enter cancels it", async () => {
    const { answer, fake } = await openConfirm();

    await fake.hit("y");
    fake.state.holdsOutput = true;
    await fake.hit(ENTER);
    fake.press(`${ESCAPE}[3~`);
    fake.showHeld();
    await fake.readAll();

    expect(answer.value).toBe(NOT_YET);
    expect(fake.screen()).toContain(SEVERAL_NOTICE);
  });
});

const WRONG_REPLY_NOTICE =
  "A reply from the terminal was wrong, so no more questions are asked.";

// What a terminal says to a run with this seed, from the question to its yes.
// The same seed always asks in the same places.
const repliesToRun = async (seed: number): Promise<string[]> => {
  const { fake, terminal } = await startAfterQuestion({
    columns: 100,
    rows: 40,
    seed,
  });

  const askedBefore = fake.asked.length;
  follow(askConfirm("Launch?", terminal));
  await fake.readAll();
  await fake.hit("y", ENTER);

  return fake.asked.slice(askedBefore).map(replyFrom);
};

describe("a reply that the terminal did not send", () => {
  // Each of the three steps to a yes asks twice.
  test.each([
    ["the replies of another run are", 2, [0, 1]],
    ["the first right reply of two is", 1, [0]],
    ["the last right reply of two is", 1, [1]],
  ])("%s not enough", async (_name, seed, taken) => {
    const replies = await repliesToRun(seed);

    const { fake, terminal } = await startAfterQuestion({
      columns: 100,
      rows: 40,
    });

    const forStep = (step: number): string =>
      taken.map((i) => replies[step * 2 + i]).join("");

    // Nothing that the program draws has reached the terminal yet.
    fake.state.holdsOutput = true;
    const answer = follow(askConfirm("Launch?", terminal));
    await settle();
    await fake.hit(forStep(0), "y", forStep(1), ENTER, forStep(2));

    expect(replies).toHaveLength(6);
    expect(answer.value).not.toBe(true);

    fake.showHeld();
    await fake.readAll();

    expect(answer.value).toMatchObject({ notice: WRONG_REPLY_NOTICE });
    expect(fake.screen()).toContain("❯ No");
  });

  test.each([1, 2, 3])(
    "column after column, %i at a time, does not open a question",
    async (size) => {
      const { fake, terminal } = await startAfterQuestion({
        columns: 100,
        rows: 40,
      });

      fake.state.holdsOutput = true;
      const answer = follow(askConfirm("Launch?", terminal));
      await settle();

      const replies = Array.from({ length: 84 }, (_, i) =>
        replyFrom({ column: 17 + i, row: 5 })
      );

      for (let i = 0; i < replies.length; i += size) {
        fake.press(replies.slice(i, i + size).join(""));
        fake.press("y");
        fake.press(ENTER);
      }

      await fake.readAll(7);
      fake.showHeld();
      await fake.readAll();

      expect(answer.value).toBeInstanceOf(PromptClosedError);
    }
  );

  test("the first of the two that confirm a yes is not enough", async () => {
    const replies = await repliesToRun(1);

    const { fake, terminal } = await startAfterQuestion({
      columns: 100,
      rows: 40,
    });

    fake.state.holdsOutput = true;
    const answer = follow(askConfirm("Launch?", terminal));
    await settle();
    const [open1, open2, yes1, yes2, enter1, enter2] = replies;
    await fake.hit(`${open1}${open2}`, "y", `${yes1}${yes2}`, ENTER, enter1);

    expect(answer.value).toBe(NOT_YET);

    await fake.hit(enter2);

    expect(answer.value).toBe(true);
  });

  test("it takes back a Yes that was marked", async () => {
    const { answer, fake } = await openConfirm();
    await fake.hit("y");

    expect(fake.screen()).toContain("❯ Yes");

    await fake.hit(replyFrom({ column: 30, row: 5 }));

    expect(answer.value).toMatchObject({ notice: WRONG_REPLY_NOTICE });
    expect(fake.screen()).toContain("❯ No");
  });

  test("nothing after it in the run can be answered", async () => {
    const { answer, fake, terminal } = await openConfirm();
    await fake.hit(replyFrom({ column: 30, row: 5 }), "y", ENTER);

    expect(answer.value).toBeInstanceOf(PromptClosedError);

    const next = follow(askSelect("Next?", ["First", "Skip"], terminal));
    await fake.readAll();
    await fake.hit(ENTER);

    expect(next.value).toMatchObject({ notice: WRONG_REPLY_NOTICE });
  });

  test("during a scan it ends every question that would follow", async () => {
    const { fake, terminal } = await start();
    fake.press(replyFrom({ column: 30, row: 5 }));

    const answer = follow(askConfirm("Launch?", terminal));
    await fake.readAll();

    expect(answer.value).toMatchObject({ notice: WRONG_REPLY_NOTICE });
    expect(fake.screen()).toBe("");
  });

  test.each([20, 26, 80, 116, 250])(
    "a guess is right less than once in a million, %i columns wide",
    async (columns) => {
      const fakes = Array.from({ length: 60 }, (_, i) => {
        const fake = createFakeTerminal({ columns, rows: i + 1 });
        void askConfirm("Launch?", new QuestionTerminal(fake.io));

        return fake;
      });

      await settle();

      const chances = fakes.map((fake) => {
        expect(fake.drawnFrom.length).toBeGreaterThan(0);

        return fake.drawnFrom.reduce((all, places) => all * places, 1);
      });

      expect(Math.min(...chances)).toBeGreaterThan(1_000_000);
    }
  );

  test("where it asks never looks like a key", async () => {
    const { fake, terminal } = await start({ columns: 20, rows: 1 });
    const answer = follow(askConfirm("?", terminal));
    await fake.readAll();
    await fake.hit("y", ENTER);

    expect(answer.value).toBe(true);
    expect(Math.min(...fake.asked.map(({ column }) => column))).toBe(17);
  });
});

describe("asking where the cursor is", () => {
  test.each([
    ["24 by 80", { columns: 80, rows: 24 }, 3],
    ["the last row of a full screen", { columns: 80, rows: 24 }, 40],
    ["a terminal 1 row high", { columns: 80, rows: 1 }, 1],
    ["a terminal 1 row high with a line above", { columns: 80, rows: 1 }, 5],
  ])(
    "leaves the screen and the cursor as they were: %s",
    async (_name, size, lineCount) => {
      const fake = createFakeTerminal(size);

      fake.io.output.write(
        Array.from({ length: lineCount }, (_, i) => `line ${i}`).join("\n")
      );

      const before = { cursor: fake.cursor(), screen: fake.screen() };
      const terminal = new QuestionTerminal(fake.io);
      void askConfirm("Launch?", terminal);
      await settle();

      expect(fake.asked.length).toBeGreaterThan(1);
      expect({ cursor: fake.cursor(), screen: fake.screen() }).toEqual(before);
    }
  );
});

describe("no answer", () => {
  test("Ctrl-C gives the terminal back and exits, also in a paste that never closes", async () => {
    const { answer, fake } = await openConfirm();

    fake.receivePaste(`${PASTE_START}y\r`);
    await fake.readAll();
    await fake.hit("\u0003");

    expect(answer.value).toBe(NOT_YET);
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

  test("keys that keep coming do not hold up the end", async () => {
    const { fake, terminal } = await openConfirm();
    fake.state.holdsOutput = true;
    await fake.hit("n", ENTER);
    const end = follow(terminal.close());

    await fake.passTime(2000);
    await fake.hit("x");

    expect(end.value).toBe(NOT_YET);

    await fake.passTime(1000);

    expect(end.value).toBeUndefined();
  });

  test("a forged reply does not hold up the end", async () => {
    const { fake, terminal } = await openConfirm();
    fake.state.holdsOutput = true;
    await fake.hit("y", replyFrom({ column: 30, row: 5 }));
    const end = follow(terminal.close());
    await settle();
    fake.showHeld();
    await fake.readAll();

    expect(end.value).toBeUndefined();
    expect(fake.state).toMatchObject(UNTOUCHED);
  });
});

// The first query is out, and the terminal has not got it yet.
const startSlow = async (options?: FakeOptions) => {
  const fake = createFakeTerminal(options);
  fake.state.holdsOutput = true;
  const terminal = new QuestionTerminal(fake.io);
  fake.exitThrough(terminal);
  follow(askConfirm("First?", terminal));
  const stops: object[] = [];

  onStop(fake, () => {
    stops.push({ ...fake.state });
  });

  await settle();

  return { fake, stops, terminal };
};

test("the keys belong to the terminal during the scan", async () => {
  const { fake } = await start();
  fake.press("y\r");
  await fake.readAll();

  expect(fake.state).toMatchObject({ isRead: false, rawMode: false });
  expect(fake.leftForTheShell()).toBe("y\n");
  expect(fake.asked).toEqual([]);
  // The system stops the command when nothing listens.
  expect(fake.handles("SIGTSTP")).toBe(false);

  fake.shellTakesOver();
  fake.signal("SIGCONT");

  expect(fake.state).toMatchObject({ marksPastes: true, rawMode: false });
  expect(fake.asked).toEqual([]);
});

test.each([
  ["y and Enter", ["y", ENTER]],
  ["y, Enter and Enter", ["y", ENTER, ENTER]],
  ["a paste", [`${PASTE_START}y\r${PASTE_END}`, ENTER]],
])("%s from the scan do not answer the first question", async (_name, keys) => {
  const { fake, terminal } = await start();

  for (const key of keys) {
    fake.press(key);
  }

  const answer = follow(askConfirm("Launch?", terminal));
  await fake.readAll();

  expect(answer.value).toBe(NOT_YET);
  expect(fake.screen()).toContain("❯ No");
});

test("a Ctrl-C that came while the scan was busy ends the run before a question", async () => {
  const { fake, terminal } = await start();
  // It waits until the scan lets go of the event loop.
  setImmediate(() => {
    fake.press("\u0003");
  });
  follow(askConfirm("Launch?", terminal));
  await settle();

  expect(fake.asked).toEqual([]);
  expect(fake.state).toMatchObject({ ...UNTOUCHED, exitCode: 130 });
});

test("a question that opens in the background leaves the terminal to the shell", async () => {
  const { fake, terminal } = await start();
  fake.shellTakesOver();
  fake.state.isInForeground = false;
  const answer = follow(askConfirm("Launch?", terminal));
  await settle();

  expect(answer.value).toBeInstanceOf(PromptClosedError);
  expect(fake.asked).toEqual([]);
  expect(fake.state).toMatchObject({ rawMode: false, wasStopped: false });
});

test.each(["SIGTSTP", "SIGINT"])(
  "%s asks nothing more once the shell has the terminal",
  async (name) => {
    const { fake } = await startSlow();
    fake.state.isInForeground = false;
    fake.signal(name);
    await settle();
    fake.showHeld();

    // The two that were out already.
    expect(fake.asked).toHaveLength(2);
    expect(fake.state.wasStopped).toBe(false);
  }
);

describe("a reply that is still on its way", () => {
  // Every way out of a run, and what is left to do when it is taken.
  const EXITS: [string, (run: Awaited<ReturnType<typeof start>>) => void][] = [
    [
      "the end of the run",
      ({ terminal }) => {
        void terminal.close();
      },
    ],
    [
      "Ctrl-C",
      ({ fake }) => {
        fake.press("\u0003");
      },
    ],
    [
      "Ctrl-\\",
      ({ fake }) => {
        fake.press("\u001C");
      },
    ],
    [
      "a stop",
      ({ fake }) => {
        fake.signal("SIGTSTP");
      },
    ],
    [
      "SIGTERM",
      ({ fake }) => {
        fake.signal("SIGTERM");
      },
    ],
  ];

  const EXITS_IN_EACH_MODE = KEY_MODES.flatMap(([mode, options]) =>
    EXITS.map(([name, leave]) => [name, mode, leave, options] as const)
  );

  test.each(EXITS_IN_EACH_MODE)(
    "is read before %s gives back a terminal that %s",
    async (_name, _mode, leave, options) => {
      const run = await startSlow(options);
      const { fake, stops } = run;
      leave(run);
      await fake.readAll();

      expect(fake.state).toMatchObject({ exitCode: null, rawMode: true });
      expect(stops).toEqual([]);

      const left: string[] = [];

      fake.onRelease(() => {
        left.push(fake.leftForTheShell());
      });

      fake.showHeld();
      await fake.readAll();

      expect(fake.asked.length).toBeGreaterThan(1);
      expect(left[0]).toBe("");
    }
  );

  test.each(EXITS_IN_EACH_MODE)(
    "holds up %s for 3 seconds at most, on a terminal that %s",
    async (_name, _mode, leave, options) => {
      const run = await startSlow(options);
      const { fake } = run;
      let releases = 0;

      fake.onRelease(() => {
        releases += 1;
      });

      leave(run);
      await fake.readAll();
      await fake.passTime(2999);

      expect(releases).toBe(0);

      await fake.passTime(1);

      expect(releases).toBeGreaterThan(0);
    }
  );

  test.each(
    KEY_MODES.flatMap(([mode, options]) =>
      [
        ["\u0003", 130],
        ["\u001C", 131],
      ].map(([key, code]) => [key, mode, code, options] as const)
    )
  )(
    "does not keep %j from ending a stop that waits, on a terminal that %s",
    async (key, _mode, exitCode, options) => {
      const { fake, stops } = await startSlow(options);
      fake.signal("SIGTSTP");
      await settle();
      fake.press(String(key));
      fake.showHeld();
      await fake.readAll();

      expect(stops).toEqual([]);
      expect(fake.state).toMatchObject({ ...UNTOUCHED, exitCode });
      expect(fake.leftForTheShell()).toBe("");
    }
  );

  test("is not waited for again when the terminal never answered", async () => {
    const fake = createFakeTerminal({ answersQueries: false });
    const terminal = new QuestionTerminal(fake.io);
    const answer = follow(askConfirm("Launch?", terminal));
    await fake.passTime(3000);

    expect(answer.value).toBeInstanceOf(PromptClosedError);

    const end = follow(terminal.close());
    await settle();

    expect(end.value).toBeUndefined();
  });

  test("keeps a run that is about to exit from asking anything", async () => {
    const { fake, terminal } = await startSlow();
    fake.press("\u0003");
    await fake.readAll();
    const answer = follow(askConfirm("Launch?", terminal));
    const end = follow(terminal.close());
    fake.showHeld();
    await fake.readAll();

    expect(answer.value).toBe(NOT_YET);
    expect(end.value).toBe(NOT_YET);
    expect(fake.screen()).not.toContain("Launch?");
    expect(fake.state).toMatchObject({ ...UNTOUCHED, exitCode: 130 });
  });

  test("that comes in one read with Ctrl-C is read too", async () => {
    const { fake } = await startSlow();
    fake.press("\u0003");
    fake.showHeld();
    await fake.readAll();

    expect(fake.state).toMatchObject({ ...UNTOUCHED, exitCode: 130 });
  });
});

describe("Ctrl-C and Ctrl-\\ at a question", () => {
  test.each(
    KEY_MODES.flatMap(([mode, options]) =>
      [
        ["\u0003", 130],
        ["\u001C", 131],
      ].map(([key, code]) => [String(key), mode, code, options] as const)
    )
  )(
    "%j exits, and a terminal that %s is as it was",
    async (key, _mode, exitCode, options) => {
      const { fake } = await openConfirm(options);
      const { sendsSignals } = createFakeTerminal(options).state;

      await fake.hit(key);

      expect(fake.state).toMatchObject({
        ...UNTOUCHED,
        exitCode,
        sendsSignals,
      });
    }
  );

  test.each(KEY_MODES)(
    "a terminal that %s sends no other signals while the CLI has it",
    async (_mode, options) => {
      const { fake } = await openConfirm(options);
      const sendsSignals = options === undefined || !("hasStty" in options);

      expect(fake.state).toMatchObject({
        rawMode: true,
        sendsSignals: sendsSignals && options?.sendsSignals !== false,
      });
    }
  );

  test("Ctrl-C does the same on Windows", async () => {
    const { fake } = await openConfirm({ hasJobControl: false });

    await fake.hit("\u0003");

    expect(fake.state).toMatchObject({ ...UNTOUCHED, exitCode: 130 });
  });
});

test("the mark and the way to confirm it reach the screen with the query", async () => {
  const { fake } = await openConfirm();
  const writes: string[] = [];
  const { write } = fake.io.output;

  fake.io.output.write = (chunk) => {
    writes.push(chunk);
    write(chunk);
  };

  await fake.hit("y");

  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain("Yes is marked. Press Enter to confirm it.");
  expect(writes[0]).toContain(`${ESCAPE}[6n`);
});

test("Enter before Yes is marked says when to press it", async () => {
  const { answer, fake } = await openConfirm();

  expect(fake.screen()).toEndWith(HOW_TO_SAY_YES);

  fake.press("y");
  fake.press(ENTER);
  await fake.readAll(1);

  expect(fake.screen()).toContain(
    "Keys that came too early were dropped. Press Enter once your choice is marked."
  );

  await fake.hit("y");

  expect(fake.screen()).toEndWith("Yes is marked. Press Enter to confirm it.");

  await fake.hit(ENTER);

  expect(answer.value).toBe(true);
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

  test("a letter that takes two columns counts as two", async () => {
    const { fake, terminal } = await start({ columns: 20 });
    // The first letter that a terminal draws two columns wide.
    follow(askSelect("Next?", ["\u1100".repeat(9), "Skip"], terminal));
    await fake.readAll();

    expect(fake.screen()).toBe(`  ✔ Next?\n❯ ${"\u1100".repeat(7)}…\n  Skip`);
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
