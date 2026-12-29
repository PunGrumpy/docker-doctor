import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";

import { runPostScanSteps } from "../src/post-scan";
import type { PostScanActions, PostScanContext } from "../src/post-scan";
import { askMultiSelect } from "../src/prompts";
import { QuestionTerminal } from "../src/question-terminal";
import { createFakeTerminal, replyFrom, settle } from "./fake-terminal";
import type { FakeTerminal } from "./fake-terminal";
import { createContext } from "./post-scan-context";

const ENTER = "\r";

const STEPS = [
  { action: "workflow", keys: ["y", ENTER], question: "GitHub Actions?" },
  { action: "overwrite", keys: ["y", ENTER], question: "Overwrite it?" },
  { action: "report files", keys: [ENTER], question: "do next?" },
  { action: "launch", keys: ["y", ENTER], question: "Launch claude" },
];

const pressAll = (fake: FakeTerminal, keys: readonly string[]): void => {
  for (const key of keys) {
    fake.press(key);
  }
};

// Every action only writes its name down.
const start = async (
  rootDir = "/home/someone/shop",
  answersQueries = true,
  skillError: string | null = null,
  overrides: Partial<PostScanContext> = {},
  workflowError: Error | null = null
) => {
  const fake = createFakeTerminal({ answersQueries, columns: 200 });
  const done: string[] = [];
  // What the agent finds when it starts.
  const handedOver: object[] = [];
  const results: boolean[] = [];

  const note = async <T>(action: string, result: T): Promise<T> => {
    done.push(action);

    return await Promise.resolve(result);
  };

  const actions: PostScanActions = {
    copyToClipboard: async () => await note("clipboard", true),
    detectLaunchableAgents: () => ["claude-code"],
    launchAgent: async () => {
      const { cursorShown, marksPastes, rawMode } = fake.state;
      const listeners = fake.listeners();
      handedOver.push({ cursorShown, listeners, marksPastes, rawMode });

      return await note("launch", true);
    },
    loadSkillInstall: async () =>
      await Promise.resolve({
        agentDisplayName: () => "Claude Code",
        installSkillForAgents: async () =>
          await note(
            "skill",
            skillError === null
              ? null
              : {
                  failed: [{ agent: "claude-code", error: skillError }],
                  installed: [],
                  stopped: [],
                }
          ),
      }),
    scaffoldActionWorkflow: async ({ confirmOverwrite }) => {
      await note("workflow", null);

      if (workflowError !== null) {
        throw workflowError;
      }

      return (await confirmOverwrite())
        ? await note("overwrite", "updated")
        : "kept";
    },
    writeDiagnosticsDirectory: async () => {
      await note("report files", null);
    },
  };

  const terminal = new QuestionTerminal(fake.io);
  fake.exitThrough(terminal);
  await fake.readAll();

  const run = async (): Promise<void> => {
    results.push(
      await runPostScanSteps(
        { ...createContext(rootDir), ...overrides },
        terminal,
        actions
      )
    );
  };

  return {
    ask: () => {
      void run();
    },
    done,
    fake,
    handedOver,
    results,
  };
};

const printed: string[] = [];
const printedErrors: string[] = [];

beforeAll(() => {
  spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(line);
  });
  spyOn(console, "error").mockImplementation((line: string) => {
    printedErrors.push(line);
  });
});

afterAll(() => {
  mock.restore();
});

test.each(STEPS.map((step, i) => [step.question, i] as const))(
  "keys from before %j was on screen do not answer it",
  async (_question, i) => {
    const { ask, done, fake } = await start();
    const { action, keys, question } = STEPS[i];
    const before = STEPS.slice(0, i).flatMap((step) => step.keys);

    if (before.length === 0) {
      pressAll(fake, keys);
      ask();
    } else {
      ask();
      await fake.readAll();
      await fake.hit(...before.slice(0, -1));

      // The terminal answers that Enter was the last key, and the next ones
      // come while the program has not drawn the question yet.
      fake.press(ENTER);
      fake.read();
      pressAll(fake, keys);
    }

    await fake.readAll(1);

    expect(fake.state.lastQuestion).toContain(question);
    expect(fake.screen()).toContain("Keys that came too early were dropped.");
    expect(done).toEqual(STEPS.slice(0, i).map((step) => step.action));

    // The menu starts from Skip now.
    await fake.hit(...(action === "report files" ? ["j", ENTER] : keys));

    expect(done).toContain(action);
  }
);

test("a scan with no finding offers the workflow and no agent", async () => {
  const { ask, done, fake, results } = await start(
    undefined,
    undefined,
    undefined,
    { diagnostics: [] }
  );

  ask();
  await fake.readAll();
  await fake.hit("n", ENTER);
  await settle();

  expect(fake.state.lastQuestion).toContain("GitHub Actions?");
  expect(done).toEqual([]);
  expect(results).toEqual([true]);
});

test("a folder name cannot redraw the launch question", async () => {
  const { ask, fake } = await start("/home/someone/shop\u001B[2J\nand more");

  ask();
  await fake.readAll();
  await fake.hit("n", ENTER, ENTER);
  await settle();

  expect(fake.state.lastQuestion).toContain(
    "in /home/someone/shop [2J and more?"
  );
});

test("a skill that cannot be installed cannot redraw the screen", async () => {
  const { ask, done, fake } = await start(
    undefined,
    undefined,
    "no access to /a\u001B[2J\n::error::forged"
  );

  printedErrors.length = 0;
  ask();
  await fake.readAll();
  await fake.hit(...STEPS.flatMap((step) => step.keys));

  expect(done).toContain("launch");
  expect(printedErrors).toHaveLength(1);
  expect(printedErrors[0]).toEndWith("no access to /a [2J ::error::forged");
});

test("a workflow that cannot be written is said and fails the run", async () => {
  const { ask, done, fake, results } = await start(
    undefined,
    undefined,
    undefined,
    undefined,
    new Error("no access to .github")
  );

  printedErrors.length = 0;
  ask();
  await fake.readAll();
  await fake.hit("y", ENTER);
  await settle();

  expect(done).toEqual(["workflow"]);
  expect(results).toEqual([false]);
  expect(printedErrors).toHaveLength(1);
  expect(printedErrors[0]).toEndWith(
    "Post-scan step failed: no access to .github"
  );
});

test("the agent gets the terminal as it was before the command", async () => {
  const { ask, fake, handedOver } = await start();

  ask();
  await fake.readAll();
  await fake.hit(...STEPS.flatMap((step) => step.keys));

  expect(handedOver).toEqual([
    { cursorShown: true, listeners: 0, marksPastes: false, rawMode: false },
  ]);
});

// A key held for 5 s repeats every 33 ms.
const HELD_ENTER = Array.from({ length: 152 }, () => ENTER);

// What Enter alone may set off from the menu. The files are in
// .docker-doctor/.
const HARMLESS = new Set(["report files", "clipboard"]);

test.each(STEPS.map((step, i) => [step.question, i] as const))(
  "Enter held down from %j on writes no workflow and starts no agent",
  async (_question, i) => {
    const { ask, done, fake, results } = await start();

    ask();
    await fake.readAll();
    await fake.hit(...STEPS.slice(0, i).flatMap((step) => step.keys));
    const doneBefore = done.length;
    await fake.hit(...HELD_ENTER);

    expect(
      done.slice(doneBefore).filter((action) => !HARMLESS.has(action))
    ).toEqual([]);
    expect(results).toEqual([true]);
  }
);

test("Enter held down at install picks only what was ticked", async () => {
  const fake = createFakeTerminal();
  const terminal = new QuestionTerminal(fake.io);
  const answers: number[][] = [];

  const ask = async (): Promise<void> => {
    answers.push(
      await askMultiSelect(
        "Agents?",
        ["Claude Code", "Codex", "Cursor"].map((label) => ({
          label,
          selected: label === "Codex",
        })),
        terminal
      )
    );
  };

  void ask();
  await fake.readAll();
  await fake.hit(...HELD_ENTER);

  expect(answers).toEqual([[1]]);
});

test.each([
  ["a terminal that does not answer", false, "did not answer"],
  ["a wrong reply", true, "was wrong"],
])(
  "%s is said in one line and is no failure",
  async (_name, answersQueries, reason) => {
    const { ask, done, fake, results } = await start(undefined, answersQueries);

    printed.length = 0;

    if (answersQueries) {
      fake.press(replyFrom({ column: 40, row: 3 }));
    }

    ask();
    await fake.readAll();
    await fake.passTime(3000);

    expect(results).toEqual([true]);
    expect(done).toEqual([]);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain(reason);
  }
);
