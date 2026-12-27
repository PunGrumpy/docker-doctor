import {
  afterAll,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";

import type { Diagnostic, JsonReport } from "@docker-doctor/core";

import { createRandom } from "../../core/test/random";
import { runPostScanSteps } from "../src/post-scan";
import type { PostScanActions } from "../src/post-scan";
import { askMultiSelect, PromptClosedError } from "../src/prompts";
import { createFakeTerminal } from "./fake-terminal";
import type { FakeTerminal } from "./fake-terminal";

// Bots answer the real questions on a fake terminal. What a bot does is a list
// of events drawn from its seed. A run that breaks is cut to the fewest events
// that still break it, and the failure shows those.

// BOT_RUNS=10000 searches further than every commit needs to.
const RUNS = Number(process.env.BOT_RUNS ?? 1000);

// The exit listeners belong to the whole process, so a bot that gets a signal
// has to run alone.
const RUNS_AT_ONCE = 250;
const BOTS_TIMEOUT_MS = 120_000;
const MAX_EVENTS = 14;
const MIN_COLUMNS = 20;

type BotEvent =
  | readonly ["close"]
  | readonly ["paste", string]
  | readonly ["resize", number]
  // The next event comes before the answer to the last one is worked through.
  | readonly ["rush"]
  | readonly ["signal"]
  | readonly ["type", string];

const KEYS = [
  "\r",
  "\r",
  "\r",
  "\n",
  "y",
  "y",
  "n",
  " ",
  "j",
  "k",
  "h",
  "\u001B[A",
  "\u001B[B",
  "\u001B",
  "é",
  "\u0004",
  "\u0003",
  "y\r",
  "\r\r",
];

const PASTES = [
  "y\r",
  "y\ry\ry\ry\r",
  " \r",
  "yes\r\njump over\r\ny\r\n".repeat(500),
];

const drawEvent = (random: () => number): BotEvent => {
  const below = (limit: number): number => Math.floor(random() * limit);
  const roll = random();

  if (roll < 0.7) {
    return ["type", KEYS[below(KEYS.length)]];
  }

  if (roll < 0.84) {
    return ["paste", PASTES[below(PASTES.length)]];
  }

  if (roll < 0.92) {
    return ["resize", MIN_COLUMNS + below(120)];
  }

  if (roll < 0.96) {
    return ["rush"];
  }

  return roll < 0.98 ? ["close"] : ["signal"];
};

// Turns of the event loop, so the same seed always takes the same course.
const TURNS_FOR_AN_ANSWER = 16;

const settle = async (turns = TURNS_FOR_AN_ANSWER): Promise<void> => {
  if (turns > 0) {
    await nextTurn();
    await settle(turns - 1);
  }
};

const AGREES = /[yhjkl]|\[[AB]/u;
const SUBMITS = /[\r\n]/u;

// Notes every step a bot sets off, with what the person typed since the
// question came up. A step nobody asked for by hand is wrong.
const watchConsent = (terminal: FakeTerminal, wrong: string[]) => {
  let typedBefore = 0;
  const { write } = terminal.io.output;

  terminal.io.output.write = (chunk) => {
    // Only a new question marks pastes.
    if (chunk.includes("\u001B[?2004h")) {
      typedBefore = terminal.state.typed.length;
    }

    write(chunk);
  };

  return (step: string): void => {
    const typed = terminal.state.typed.slice(typedBefore);

    if (!AGREES.test(typed) || !SUBMITS.test(typed)) {
      wrong.push(`${step} after ${JSON.stringify(typed)}`);
    }
  };
};

const diagnostic: Diagnostic = {
  category: "Security",
  file: "Dockerfile",
  help: "Add a non-root user.",
  message: "The container runs as root.",
  rule: "docker-doctor/no-root-user",
  severity: "error",
};

const report: JsonReport = {
  analyzedFiles: 1,
  baseline: null,
  diagnostics: [],
  failures: [],
  label: "Good",
  project: { composeFiles: [], dockerfiles: ["Dockerfile"] },
  schemaVersion: 8,
  score: 80,
  suppressed: [],
  timestamp: "2026-01-01T00:00:00.000Z",
};

type Bot = (terminal: FakeTerminal, wrong: string[]) => Promise<void>;

const answerAfterScan: Bot = async (terminal, wrong) => {
  const checkConsent = watchConsent(terminal, wrong);

  const actions: PostScanActions = {
    copyToClipboard: async () => await Promise.resolve(true),
    detectLaunchableAgents: () => ["claude-code"],
    launchAgent: async () => {
      checkConsent("launch");

      return await Promise.resolve(true);
    },
    loadSkillInstall: async () =>
      await Promise.resolve({
        agentDisplayName: () => "Claude Code",
        installSkillForAgents: async () => {
          checkConsent("skill install");

          return await Promise.resolve(null);
        },
      }),
    scaffoldActionWorkflow: async ({ confirmOverwrite }) => {
      checkConsent("workflow");

      if (!(await confirmOverwrite())) {
        return "kept";
      }

      checkConsent("overwrite");

      return "updated";
    },
    writeDiagnosticsDirectory: async () => {
      await Promise.resolve();
    },
  };

  await runPostScanSteps(
    {
      diagnostics: [diagnostic],
      ignoredConfig: false,
      report,
      rootDir: "/home/someone/projects/a-long-company-name/services/checkout",
    },
    actions,
    terminal.io,
    async () => {
      await settle(2);
    }
  );
};

const answerInstall: Bot = async (terminal, wrong) => {
  await askMultiSelect(
    "Which coding agents should get the docker-doctor skill?",
    ["Claude Code", "Codex", "Cursor", "OpenCode"].map((label) => ({
      label,
      selected: label === "Codex",
    })),
    terminal.io
  );

  if (!SUBMITS.test(terminal.state.typed)) {
    wrong.push("install answered without Enter");
  }
};

// A signal handler exits, and only the exit listeners still run.
const exitBySignal = (
  listeners: ReturnType<typeof process.listeners>
): void => {
  for (const listener of process.listeners("exit")) {
    if (!listeners.includes(listener)) {
      listener(143);
    }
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

const runBot = async (
  bot: Bot,
  columns: number,
  events: readonly BotEvent[]
): Promise<string[]> => {
  const exitListeners = process.listeners("exit");
  const terminal = createFakeTerminal(columns);
  const wrong: string[] = [];
  const progress = { done: false };

  const run = async (): Promise<void> => {
    try {
      await bot(terminal, wrong);
    } catch (error: unknown) {
      if (!(error instanceof PromptClosedError)) {
        wrong.push(`threw ${String(error)}`);
      }
    }

    progress.done = true;
  };

  const checkTerminal = (): void => {
    if (terminal.state.rawMode) {
      wrong.push("raw mode stays on");
    }

    if (!terminal.state.cursorShown) {
      wrong.push("the cursor stays hidden");
    }

    if (terminal.state.marksPastes) {
      wrong.push("pastes stay marked");
    }
  };

  const play = async (
    [event, ...rest]: readonly BotEvent[],
    turns = TURNS_FOR_AN_ANSWER
  ): Promise<void> => {
    await settle(turns);

    if (event === undefined || progress.done) {
      return;
    }

    if (event[0] === "type") {
      terminal.type(event[1]);
    } else if (event[0] === "paste") {
      terminal.paste(event[1]);
    } else if (event[0] === "resize") {
      [, terminal.state.columns] = event;
    } else if (event[0] === "signal") {
      exitBySignal(exitListeners);
      terminal.state.rawMode = false;
      checkTerminal();

      return;
    } else if (event[0] === "close") {
      terminal.close();

      return;
    }

    await play(rest, rest[0]?.[0] === "rush" ? 1 : TURNS_FOR_AN_ANSWER);
  };

  void run();
  await play(events);
  terminal.close();
  await settle(TURNS_FOR_AN_ANSWER * 2);
  checkTerminal();

  if (!progress.done) {
    wrong.push("the question never ends");
  }

  if (terminal.stream.listenerCount("data") > 0) {
    wrong.push("a finished question still listens");
  }

  // Terminals disagree on how a resize rewraps old rows.
  if (!events.some(([kind]) => kind === "resize")) {
    wrong.push(
      ...repeatedQuestions(terminal.screen()).map(
        (question) => `"${question}" shows more than once`
      )
    );
  }

  return wrong;
};

const fewestEvents = async (
  bot: Bot,
  columns: number,
  events: readonly BotEvent[],
  index = 0
): Promise<readonly BotEvent[]> => {
  if (index >= events.length) {
    return events;
  }

  const without = events.toSpliced(index, 1);
  const wrong = await runBot(bot, columns, without);

  return wrong.length > 0
    ? await fewestEvents(bot, columns, without, index)
    : await fewestEvents(bot, columns, events, index + 1);
};

interface Break {
  readonly columns: number;
  readonly events: readonly BotEvent[];
  readonly seed: number;
  readonly wrong: readonly string[];
}

const runSeed = async (
  bot: Bot,
  seed: number,
  isAlone: boolean
): Promise<Break[]> => {
  const random = createRandom(seed);
  const columns = MIN_COLUMNS + Math.floor(random() * 120);

  const drawn = Array.from(
    { length: 1 + Math.floor(random() * MAX_EVENTS) },
    () => drawEvent(random)
  ).filter(([kind]) => isAlone || kind !== "signal");

  const wrong = await runBot(bot, columns, drawn);

  if (wrong.length === 0) {
    return [];
  }

  return [
    {
      columns,
      events: await fewestEvents(bot, columns, drawn),
      seed,
      wrong,
    },
  ];
};

const runBots = async (
  bot: Bot,
  runsAtOnce: number,
  firstSeed = 1
): Promise<Break[]> => {
  if (firstSeed > RUNS) {
    return [];
  }

  const breaks = await Promise.all(
    Array.from(
      { length: runsAtOnce },
      async (_, i) => await runSeed(bot, firstSeed + i, runsAtOnce === 1)
    )
  );

  const found = breaks.flat();

  return found.length > 0
    ? found.slice(0, 5)
    : await runBots(bot, runsAtOnce, firstSeed + runsAtOnce);
};

beforeAll(() => {
  spyOn(console, "log").mockImplementation(() => {});
});

afterAll(() => {
  mock.restore();
});

describe("bots at the questions", () => {
  test(
    `${RUNS} seeds after a scan`,
    async () => {
      expect(await runBots(answerAfterScan, RUNS_AT_ONCE)).toEqual([]);
    },
    BOTS_TIMEOUT_MS
  );

  test(
    `${RUNS} seeds at install`,
    async () => {
      expect(await runBots(answerInstall, 1)).toEqual([]);
    },
    BOTS_TIMEOUT_MS
  );
});
