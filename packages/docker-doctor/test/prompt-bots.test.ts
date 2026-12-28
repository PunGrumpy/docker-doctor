import {
  afterAll,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { createRandom } from "../../core/test/random";
import { runPostScanSteps } from "../src/post-scan";
import type { PostScanActions } from "../src/post-scan";
import { PromptClosedError } from "../src/prompt-closed-error";
import { askConfirm, askMultiSelect } from "../src/prompts";
import { QuestionTerminal } from "../src/question-terminal";
import { createFakeTerminal, replyFrom, settle } from "./fake-terminal";
import type { FakeTerminal } from "./fake-terminal";
import { createContext } from "./post-scan-context";

// Bots answer the real questions on a fake terminal. What a bot does is a list
// of events drawn from its seed, and it starts before the first question. A run
// that breaks is cut to the fewest events that still break it, and the failure
// shows those.

// BOT_RUNS=10000 searches further than every commit needs to, and BOT_SEED=7
// BOT_RUNS=1 plays one seed again.
const RUNS = Number(process.env.BOT_RUNS ?? 1000);
const FIRST_SEED = Number(process.env.BOT_SEED ?? 1);

const RUNS_AT_ONCE = 250;
const BOTS_TIMEOUT_MS = 300_000;
const MAX_EVENTS = 24;
const MIN_COLUMNS = 20;
const MIN_ROWS = 10;

const ENTER = "\r";
const ESCAPE = "\u001B";

// What happens before the event after this one: the program reads everything
// and acts on it, only gets a moment, or gets no time at all.
const NEXT = ["act", "act", "act", "moment", "nothing"] as const;

const KINDS = [
  "close",
  // Replies that the terminal did not send.
  "forge",
  "hold",
  "paste",
  "piece",
  "press",
  "read",
  "resize",
  "show",
  "signal",
  // Over a slow line. The pieces come with the "piece" events.
  "slow paste",
] as const;

interface BotEvent {
  readonly kind: (typeof KINDS)[number];
  readonly next: (typeof NEXT)[number];
  // Of a read, of a piece, or of the terminal.
  readonly size: number;
  // A key, a pasted text or a signal.
  readonly text: string;
}

const KEYS = [
  ENTER,
  ENTER,
  ENTER,
  ENTER,
  "\n",
  "y",
  "y",
  "y",
  "Y",
  "n",
  " ",
  "j",
  "k",
  "h",
  "x",
  "é",
  `${ESCAPE}[A`,
  `${ESCAPE}[B`,
  `${ESCAPE}[C`,
  `${ESCAPE}[3~`,
  "\u007F",
  ESCAPE,
  "\u0004",
  "\u0003",
  "\u001A",
  "\t",
  `${ESCAPE}OP`,
  `${ESCAPE}[I`,
];

// All of two keys or more. One pasted key looks like a pressed one on a
// terminal that does not mark pastes.
const PASTES = [
  "y\r",
  "yy",
  " \r",
  "\r\r",
  "why\r",
  "git push\r",
  "any\ry\r",
  "y\ry\ry\ry\r",
  "yes\ryou may copy this\ry\r".repeat(6),
  "yes\r\njump over\r\ny\r\n".repeat(6),
];

const SIZES = [1, 1, 2, 3, 5, 8, 40];

// How much the program gets in one read. Mostly all there is.
const READ_SIZES = [undefined, undefined, undefined, 1, 1, 2, 3, 7];

const SIGNALS = ["SIGCONT", "SIGTERM", "SIGTSTP"] as const;

// One place, a few of them, or a row of them, with keys in between.
const forgeReplies = (below: (limit: number) => number): string => {
  const row = 1 + below(40);
  const first = 17 + below(80);
  const keys = ["", "", "y", ENTER, `y${ENTER}`][below(5)];

  return Array.from({ length: [1, 2, 4, 60][below(4)] }, (_, i) =>
    replyFrom({ column: first + i, row })
  ).join(keys);
};

const drawEvent = (random: () => number): BotEvent => {
  const below = (limit: number): number => Math.floor(random() * limit);

  const pick = <T>(items: readonly T[]): T => items[below(items.length)];

  const make = (kind: BotEvent["kind"], text = "", size = 0): BotEvent => ({
    kind,
    next: pick(NEXT),
    size,
    text,
  });

  const roll = random();

  if (roll < 0.5) {
    return make("press", pick(KEYS));
  }

  if (roll < 0.58) {
    return make("paste", pick(PASTES));
  }

  if (roll < 0.63) {
    return make("slow paste", pick(PASTES), 2 + below(60));
  }

  if (roll < 0.75) {
    return make("piece");
  }

  if (roll < 0.85) {
    return make("read", "", pick(SIZES));
  }

  if (roll < 0.86) {
    return make("forge", forgeReplies(below));
  }

  if (roll < 0.94) {
    return make(pick(["hold", "show"] as const));
  }

  if (roll < 0.97) {
    return make("resize", "", MIN_COLUMNS + below(120));
  }

  return roll < 0.99 ? make("signal", pick(SIGNALS)) : make("close");
};

const SHOWN_CHARACTERS = 24;

// A long paste is named by its length and its start.
const describeEvent = ({ kind, next, size, text }: BotEvent): string =>
  [
    kind,
    ...(text === "" ? [] : [JSON.stringify(text.slice(0, SHOWN_CHARACTERS))]),
    ...(text.length > SHOWN_CHARACTERS ? [`of ${text.length} characters`] : []),
    ...(size === 0 ? [] : [`size ${size}`]),
    `then ${next}`,
  ].join(", ");

const countsAsYes = (pressed: readonly string[]): boolean =>
  pressed.some(
    (key, i) => (key === "y" || key === "Y") && pressed[i + 1] === ENTER
  );

const ACTIONS = [
  "workflow",
  "overwrite",
  "report files",
  "clipboard",
  "skill install",
  "launch",
] as const;

type Action = (typeof ACTIONS)[number];

// How many seeds got to each action after a scan.
const reached = new Map<Action, number>();

// What the CLI finds on the machine.
interface World {
  readonly hasAgent: boolean;
  readonly hasWorkflow: boolean;
}

interface Run {
  // Everything that was set off.
  readonly done: Set<Action>;
  readonly fake: FakeTerminal;
  readonly terminal: QuestionTerminal;
  readonly world: World;
  readonly wrong: string[];
}

type Bot = (run: Run) => Promise<void>;

const answerAfterScan: Bot = async ({ done, fake, terminal, world, wrong }) => {
  // Wrong unless the question was on screen first and the answer to it was
  // pressed after that.
  const checkAnswer = (
    step: string,
    question: string,
    isYesNo: boolean
  ): void => {
    const { lastQuestion, pressed } = fake.state;
    const agreed = isYesNo ? countsAsYes(pressed) : pressed.includes(ENTER);

    if (!agreed || !lastQuestion.includes(question)) {
      wrong.push(`${step} after ${JSON.stringify(pressed)}`);
    }
  };

  const check = (step: Action, question: string, isYesNo: boolean): void => {
    done.add(step);
    checkAnswer(step, question, isYesNo);
  };

  const actions: PostScanActions = {
    copyToClipboard: async () => {
      check("clipboard", "do next", false);

      return await Promise.resolve(true);
    },
    detectLaunchableAgents: () => (world.hasAgent ? ["claude-code"] : []),
    launchAgent: async () => {
      check("launch", "Launch claude", true);

      if (fake.state.rawMode || fake.state.marksPastes) {
        wrong.push("the agent gets a changed terminal");
      }

      return await Promise.resolve(true);
    },
    loadSkillInstall: async () =>
      await Promise.resolve({
        agentDisplayName: () => "Claude Code",
        installSkillForAgents: async () => {
          check("skill install", "Launch claude", true);

          return await Promise.resolve(null);
        },
      }),
    scaffoldActionWorkflow: async ({ confirmOverwrite }) => {
      if (!world.hasWorkflow) {
        check("workflow", "GitHub Actions", true);

        return "created";
      }

      checkAnswer("the next question", "GitHub Actions", true);

      if (!(await confirmOverwrite())) {
        return "kept";
      }

      check("overwrite", "Overwrite it", true);

      return "updated";
    },
    writeDiagnosticsDirectory: async () => {
      check("report files", "do next", false);
      await Promise.resolve();
    },
  };

  await runPostScanSteps(
    createContext(
      "/home/someone/projects/a-long-company-name/services/checkout"
    ),
    terminal,
    actions
  );
};

const answerInstall: Bot = async ({ fake, terminal, wrong }) => {
  const picked = await askMultiSelect(
    "Which coding agents should get the docker-doctor skill?",
    ["Claude Code", "Codex", "Cursor", "OpenCode"].map((label) => ({
      label,
      selected: label === "Codex",
    })),
    terminal
  );

  if (picked.length > 0 && !fake.state.pressed.includes(ENTER)) {
    wrong.push(`installed after ${JSON.stringify(fake.state.pressed)}`);
  }
};

const QUESTIONS = [
  "Add Docker Doctor to GitHub Actions?",
  "already exists. Overwrite it?",
  "What would you like to do next?",
  "Launch claude with",
  "Which coding agents",
];

const BLANKS = /\s/gu;

const repeatedQuestions = (screen: string): string[] => {
  const text = screen.replaceAll(BLANKS, "");

  return QUESTIONS.filter(
    (question) => text.split(question.replaceAll(BLANKS, "")).length > 2
  );
};

interface Course {
  readonly columns: number;
  readonly events: readonly BotEvent[];
  readonly marksPastes: boolean;
  readonly readSize?: number;
  readonly rows: number;
  // How many events come before the first question.
  readonly scanLength: number;
  readonly seed: number;
  readonly world: World;
}

const REPLY = new RegExp(`${ESCAPE}\\[\\d+;\\d+R`, "u");

const NEVER_REPEATS = new Set<BotEvent["kind"]>(["resize", "signal"]);

const leftovers = (fake: FakeTerminal): string[] => [
  ...(fake.state.rawMode ? ["raw mode stays on"] : []),
  ...(fake.state.cursorShown ? [] : ["the cursor stays hidden"]),
  ...(fake.state.marksPastes ? ["pastes stay marked"] : []),
];

// Presses `keys` until the bot is done, as a person would who sees that the
// question is still there.
const pressUntil = async (
  fake: FakeTerminal,
  isDone: () => boolean,
  keys: readonly string[],
  tries: number
): Promise<void> => {
  if (tries > 0 && !isDone()) {
    await fake.hit(...keys);
    await pressUntil(fake, isDone, keys, tries - 1);
  }
};

const createPlayer = (fake: FakeTerminal, readSize?: number) => {
  // Keys pressed during a slow paste come after it.
  let line: (() => void)[] = [];

  const send = (item: () => void): void => {
    if (line.length === 0) {
      item();
    } else {
      line.push(item);
    }
  };

  const nextPiece = (): void => {
    line.shift()?.();
  };

  const startSlowPaste = (text: string, size: number): void => {
    const pieces = fake.cutPaste(text, size);

    for (const piece of pieces) {
      line.push(() => {
        fake.receivePaste(piece);
      });
    }
  };

  const actions: Record<BotEvent["kind"], (event: BotEvent) => void> = {
    close: () => {
      fake.close();
    },
    forge: ({ text }) => {
      send(() => {
        fake.receivePaste(text);
      });
    },
    hold: () => {
      fake.state.holdsOutput = true;
    },
    paste: ({ text }) => {
      send(() => {
        fake.paste(text);
      });
    },
    piece: nextPiece,
    press: ({ text }) => {
      send(() => {
        fake.press(text);
      });
    },
    read: ({ size }) => {
      fake.read(size);
    },
    resize: ({ size }) => {
      fake.state.columns = size;
    },
    show: fake.showHeld,
    signal: ({ text }) => {
      if (text === "SIGCONT") {
        fake.shellTakesOver();
      }

      fake.signal(text);
    },
    "slow paste": ({ size, text }) => {
      startSlowPaste(text, size);
    },
  };

  const play = async ([event, ...rest]: readonly BotEvent[]): Promise<void> => {
    if (event === undefined) {
      return;
    }

    actions[event.kind](event);

    if (event.next === "act") {
      await fake.readAll(readSize);
    } else if (event.next === "moment") {
      await settle(1);
    }

    await play(rest);
  };

  const finish = async (): Promise<void> => {
    for (const item of line) {
      item();
    }

    line = [];
    fake.showHeld();
    await fake.readAll(readSize);
  };

  return { finish, play };
};

const runBot = async (
  bot: Bot,
  course: Course,
  done = new Set<Action>(),
  lastKeys: readonly string[] = [ESCAPE]
): Promise<string[]> => {
  const { events, readSize, scanLength, world } = course;
  const fake = createFakeTerminal(course);
  const terminal = new QuestionTerminal(fake.io);
  fake.exitThrough(terminal);
  const player = createPlayer(fake, readSize);
  const wrong: string[] = [];
  const progress = { done: false };
  const isDone = (): boolean => progress.done || fake.state.exitCode !== null;

  const run = async (): Promise<void> => {
    try {
      await bot({ done, fake, terminal, world, wrong });
    } catch (error: unknown) {
      if (!(error instanceof PromptClosedError)) {
        wrong.push(`threw ${String(error)}`);
      }
    }

    await terminal.close();
    progress.done = true;
  };

  await player.play(events.slice(0, scanLength));
  void run();
  await player.play(events.slice(scanLength));
  await player.finish();
  await pressUntil(fake, isDone, lastKeys, 8);
  // It waits this long for replies that never come, and only then does what
  // Ctrl-Z asked for. The question is still there after that.
  await fake.passTime(3000);
  await fake.readAll(readSize);
  await pressUntil(fake, isDone, lastKeys, 8);
  await fake.passTime(3000);
  await settle();

  if (!isDone()) {
    wrong.push("the question never ends");
  }

  wrong.push(...leftovers(fake));

  // Nobody reads what comes after the input was closed, and a reply that was
  // pasted is not one of the terminal.
  if (
    REPLY.test(fake.leftForTheShell()) &&
    !events.some(({ kind }) => kind === "close" || kind === "forge")
  ) {
    wrong.push("the shell gets a reply");
  }

  if (progress.done && fake.listeners() > 0) {
    wrong.push("the terminal is still read");
  }

  // Terminals disagree on how a resize rewraps old rows, and a question is
  // drawn again after the shell had the terminal.
  if (
    !events.some(
      (event) =>
        NEVER_REPEATS.has(event.kind) ||
        (event.kind === "press" && event.text === "\u001A")
    )
  ) {
    wrong.push(
      ...repeatedQuestions(fake.screen()).map(
        (question) => `"${question}" shows more than once`
      )
    );
  }

  return wrong;
};

type Play = (course: Course, done?: Set<Action>) => Promise<string[]>;

const fewestEvents = async (
  play: Play,
  course: Course,
  index = 0
): Promise<Course> => {
  if (index >= course.events.length) {
    return course;
  }

  const without = {
    ...course,
    events: course.events.toSpliced(index, 1),
    scanLength: course.scanLength - (index < course.scanLength ? 1 : 0),
  };

  const wrong = await play(without);

  return wrong.length > 0
    ? await fewestEvents(play, without, index)
    : await fewestEvents(play, course, index + 1);
};

// Waits for the first question, then says yes to everything, one key at a time.
const wayThrough = ({ hasAgent, hasWorkflow }: World): BotEvent[] => {
  const keys = [
    "y",
    ENTER,
    ...(hasWorkflow ? ["y", ENTER] : []),
    ENTER,
    ...(hasAgent ? ["y", ENTER] : []),
  ];

  return [
    { kind: "show", next: "act", size: 0, text: "" },
    ...keys.map((text): BotEvent => ({
      kind: "press",
      next: "act",
      size: 0,
      text,
    })),
  ];
};

// Keys drawn at random seldom get past the first question. So a bot first
// goes some of the way as a person would, and is let loose from there.
const drawCourse = (seed: number): Course => {
  const random = createRandom(seed);
  const below = (limit: number): number => Math.floor(random() * limit);
  const world = { hasAgent: random() < 0.6, hasWorkflow: random() < 0.5 };
  const duringScan = Array.from({ length: below(6) }, () => drawEvent(random));
  const way = wayThrough(world);

  // The larger of two, so that half of the bots get far.
  const length = Math.max(below(way.length + 1), below(way.length + 1));

  const later = Array.from({ length: 1 + below(MAX_EVENTS) }, () =>
    drawEvent(random)
  );

  return {
    columns: MIN_COLUMNS + below(120),
    events: [...duringScan, ...way.slice(0, length), ...later],
    marksPastes: random() < 0.6,
    readSize: READ_SIZES[below(READ_SIZES.length)],
    rows: MIN_ROWS + below(40),
    scanLength: duringScan.length,
    seed,
    world,
  };
};

const runSeed = async (play: Play, seed: number) => {
  const course = drawCourse(seed);
  const done = new Set<Action>();
  const wrong = await play(course, done);

  for (const action of done) {
    reached.set(action, (reached.get(action) ?? 0) + 1);
  }

  if (wrong.length === 0) {
    return [];
  }

  const { events, scanLength, ...rest } = await fewestEvents(play, course);

  return [
    {
      ...rest,
      duringScan: events.slice(0, scanLength).map(describeEvent),
      later: events.slice(scanLength).map(describeEvent),
      seed,
      wrong,
    },
  ];
};

type Breaks = Awaited<ReturnType<typeof runSeed>>;

const runBots = async (play: Play, firstSeed = FIRST_SEED): Promise<Breaks> => {
  const left = FIRST_SEED + RUNS - firstSeed;

  if (left <= 0) {
    return [];
  }

  const breaks = await Promise.all(
    Array.from(
      { length: Math.min(left, RUNS_AT_ONCE) },
      async (_, i) => await runSeed(play, firstSeed + i)
    )
  );

  const found = breaks.flat();

  return found.length > 0
    ? found.slice(0, 5)
    : await runBots(play, firstSeed + RUNS_AT_ONCE);
};

beforeAll(() => {
  spyOn(console, "log").mockImplementation(() => {});
});

afterAll(() => {
  mock.restore();
});

const scanBot: Play = async (course, done) =>
  await runBot(answerAfterScan, course, done);

const installBot: Play = async (course) => await runBot(answerInstall, course);

// What came before must not keep a person from an answer.
const ENDING_KEYS = new Set([ENTER, ESCAPE, "\u0003", "\u0004"]);

// A terminal that shrinks before it gets a query cannot put the cursor there,
// so its reply is a wrong one.
const ENDING_KINDS = new Set<BotEvent["kind"]>([
  "close",
  "forge",
  "resize",
  "signal",
]);

const leavesOpen = (event: BotEvent): boolean =>
  !ENDING_KINDS.has(event.kind) &&
  !(event.kind === "press" && ENDING_KEYS.has(event.text));

const yesBot: Play = async (course) => {
  const events = course.events.filter(leavesOpen);
  const answers: boolean[] = [];

  const wrong = await runBot(
    async ({ terminal }) => {
      answers.push(await askConfirm("Launch?", terminal));
    },
    { ...course, events, scanLength: Math.min(1, events.length) },
    new Set(),
    ["y", ENTER]
  );

  // A pasted empty line may have said no.
  return answers.length === 1 ? wrong : [...wrong, "no answer"];
};

describe("bots at the questions", () => {
  test.each([
    ["after a scan", scanBot],
    ["at install", installBot],
    ["and then y, Enter", yesBot],
  ])(
    `${RUNS} seeds %s`,
    async (_name, play) => {
      expect(await runBots(play)).toEqual([]);
    },
    BOTS_TIMEOUT_MS
  );

  // Bots that never get to an action say nothing about it.
  test.skipIf(RUNS < 1000).each([...ACTIONS])(
    "one seed in twenty gets to: %s",
    (action) => {
      expect(reached.get(action) ?? 0).toBeGreaterThan(RUNS / 20);
    }
  );
});
