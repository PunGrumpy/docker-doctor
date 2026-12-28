import { expect, mock, test } from "bun:test";
import childProcess from "node:child_process";
import type { SpawnOptions } from "node:child_process";

import { runStty, TerminalMode } from "../src/terminal-mode";

const REAL_CHILD_PROCESS = { ...childProcess, default: childProcess };

const ignoreRawMode = (): void => undefined;

test("a terminal that is not set back at the first try gets a second one", () => {
  const calls: string[] = [];
  let failures = 1;

  const mode = new TerminalMode(
    () => {
      calls.push("raw");
    },
    (args) => {
      calls.push(args.join(" "));

      if (args.includes("found")) {
        failures -= 1;

        return failures < 0 ? "" : null;
      }

      return "found\n";
    },
    true
  );

  mode.hold();
  calls.length = 0;
  mode.release();

  expect(calls).toEqual(["found", "found"]);
});

// Ctrl-Z stops the whole group of the CLI. Node never comes back from the start
// of a child that is stopped there.
test("no stty is started in the group of the CLI", async () => {
  const started: (boolean | undefined)[] = [];

  await mock.module("node:child_process", () => ({
    ...REAL_CHILD_PROCESS,
    spawnSync: (_file: string, args: string[], { detached }: SpawnOptions) => {
      started.push(detached);

      return { status: args.includes("found") ? 1 : 0, stdout: "found\n" };
    },
  }));

  try {
    const mode = new TerminalMode(ignoreRawMode, runStty, true);

    mode.hold();
    mode.release();
  } finally {
    await mock.module("node:child_process", () => REAL_CHILD_PROCESS);
  }

  // Two to take the mode, and two tries to set it back.
  expect(started).toEqual([true, true, true, true]);
});
