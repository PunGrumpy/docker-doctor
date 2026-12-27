import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";

import { runPostScanSteps } from "../src/post-scan";
import type { PostScanActions } from "../src/post-scan";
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
const start = async (rootDir = "/home/someone/shop", answersQueries = true) => {
  const fake = createFakeTerminal({ answersQueries, columns: 200 });
  const done: string[] = [];
  const results: boolean[] = [];

  const note = async <T>(action: string, result: T): Promise<T> => {
    done.push(action);

    return await Promise.resolve(result);
  };

  const actions: PostScanActions = {
    copyToClipboard: async () => await note("clipboard", true),
    detectLaunchableAgents: () => ["claude-code"],
    launchAgent: async () => await note("launch", true),
    loadSkillInstall: async () =>
      await Promise.resolve({
        agentDisplayName: () => "Claude Code",
        installSkillForAgents: async () => await note("skill", null),
      }),
    scaffoldActionWorkflow: async ({ confirmOverwrite }) => {
      await note("workflow", null);

      return (await confirmOverwrite())
        ? await note("overwrite", "updated")
        : "kept";
    },
    writeDiagnosticsDirectory: async () => {
      await note("report files", null);
    },
  };

  const terminal = new QuestionTerminal(fake.io);
  await fake.readAll();

  const run = async (): Promise<void> => {
    results.push(
      await runPostScanSteps(createContext(rootDir), terminal, actions)
    );
  };

  return {
    ask: () => {
      void run();
    },
    done,
    fake,
    results,
  };
};

const printed: string[] = [];

beforeAll(() => {
  spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(line);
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

test.each([
  ["a terminal that does not answer", false, "did not answer"],
  ["a wrong reply", true, "was wrong"],
])(
  "%s is said in one line and is no failure",
  async (_name, answersQueries, reason) => {
    const { ask, done, fake, results } = await start(undefined, answersQueries);

    printed.length = 0;
    await fake.hit(
      ...(answersQueries ? [replyFrom({ column: 40, row: 3 })] : [])
    );
    ask();
    await fake.passTime(3000);

    expect(results).toEqual([true]);
    expect(done).toEqual([]);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain(reason);
  }
);
