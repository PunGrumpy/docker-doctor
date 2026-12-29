import { beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the built CLI on a pseudo-terminal, the way a person starts it. The
// piped runs in the other test files never take the interactive path.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const fixture = (name: string) => path.join(import.meta.dir, "fixtures", name);

const TERMINAL_COLUMNS = 100;
const TERMINAL_ROWS = 40;
const RUN_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 15_000;

// Skips the score animation so the output settles at once. CI would do that
// too, but it also turns the prompts off.
const STILL_ENV = { NO_ANIMATION: "1" };

// Each test sets the variables it means, so the shell's own do not leak in.
const TESTED_VARIABLES = new Set(["CI", "NO_COLOR", "FORCE_COLOR"]);

const BASE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !TESTED_VARIABLES.has(name))
);

const SCAN_SUMMARY =
  /Scanned (?<count>\d+) (?<noun>files?) in \d+\.\ds(?<rest>.*)/u;

const WORKFLOW_PROMPT = /Add Docker Doctor to GitHub Actions\?/u;
const HANDOFF_MENU = /Claude Code/u;

const LAUNCH_PROMPT =
  /Launch claude with --dangerously-skip-permissions in .*\? It will edit files without asking for approval\./u;

const NO_CONFIG_NOTE =
  "Agents are not offered after --no-config, because they would run in this repository without asking for approval.";

const SCORE_BOX = /\/ 100/u;
const ESCAPE = String.fromCodePoint(0x1b);
const COLOR_SEQUENCE = new RegExp(`${ESCAPE}\\[[\\d;]*m`, "u");

const SCORE_BOX_LINES = 4;

// The lines of the last score box in the output.
const scoreBoxOf = (output: string): string[] => {
  const lines = output.split("\r\n");
  const first = lines.findLastIndex((line) => SCORE_BOX.test(line));

  return lines
    .slice(first, first + SCORE_BOX_LINES)
    .map((line) => line.slice(line.lastIndexOf("\r") + 1));
};

const decoder = new TextDecoder();

// Each key is sent on its own, once its text shows and the terminal has
// answered for everything drawn so far.
interface Step {
  // Does not wait for a question.
  readonly inScan?: boolean;
  readonly keys?: readonly string[];
  readonly signal?: NodeJS.Signals;
  readonly when: RegExp;
}

// What the CLI writes when a scan starts that can end in a question.
const SCAN_STARTED = `${ESCAPE}[?2004h`;

// The CLI puts the cursor somewhere and asks for it.
const CURSOR_QUERY = new RegExp(
  `${ESCAPE}\\[(?<place>\\d+;\\d+)H${ESCAPE}\\[6n`,
  "gu"
);

// It does so more than once for each thing it draws.
const CURSOR_QUERIES = new RegExp(
  `${ESCAPE}7(?:${ESCAPE}\\[\\d+;\\d+H${ESCAPE}\\[6n)+${ESCAPE}8`,
  "gu"
);

interface Keyboard {
  readonly kill: (signal: NodeJS.Signals) => void;
  readonly write: (text: string) => void;
}

const keyboardOf = (proc: Bun.Subprocess): Keyboard => ({
  kill: (signal) => {
    proc.kill(signal);
  },
  write: (text) => {
    proc.terminal?.write(text);
  },
});

// The part of a terminal that Bun's does not have: it says where the cursor
// is. Returns what to call after each piece of output, which can end between
// two queries.
const createResponder = (steps: readonly Step[]) => {
  const pending = steps.flatMap(({ keys = [""], signal, ...step }) =>
    keys.map((key) => ({ ...step, key, signal }))
  );

  let answered = 0;

  return (output: string, keyboard: Keyboard): void => {
    const drawn = [...output.matchAll(CURSOR_QUERIES)].slice(answered);
    answered += drawn.length;

    for (const [queries] of drawn) {
      for (const query of queries.matchAll(CURSOR_QUERY)) {
        keyboard.write(`${ESCAPE}[${query.groups?.place}R`);
      }
    }

    const [next] = pending;

    if (
      !next?.when.test(output) ||
      (drawn.length === 0 && next.inScan !== true)
    ) {
      return;
    }

    pending.shift();

    if (next.signal === undefined) {
      keyboard.write(next.key);
    } else {
      keyboard.kill(next.signal);
    }
  };
};

test("the terminal of these tests answers every query before it sends a key", () => {
  const sent: string[] = [];

  const respond = createResponder([{ keys: ["y"], when: /Launch/u }]);

  const queries = [
    `${ESCAPE}[5;20H${ESCAPE}[6n`,
    `${ESCAPE}[6;30H${ESCAPE}[6n`,
  ];

  const output = `Launch?${ESCAPE}7${queries.join("")}${ESCAPE}8`;

  const keyboard: Keyboard = {
    kill: (signal) => {
      sent.push(signal);
    },
    write: (text) => {
      sent.push(text);
    },
  };

  for (let end = 1; end <= output.length; end += 1) {
    respond(output.slice(0, end), keyboard);
  }

  expect(sent).toEqual([`${ESCAPE}[5;20R`, `${ESCAPE}[6;30R`, "y"]);
});

// The handoff prompt after the report waits for a key press, so a run that
// does not answer it never exits by itself. Stop it once the output the test
// needs has arrived. A test that answers every prompt passes "exit" instead,
// to let the CLI finish. The steps are taken in order, each once.
const runOnTerminal = async (
  args: string[],
  until: RegExp | "exit",
  env: Record<string, string> = {},
  steps: readonly Step[] = []
): Promise<string> => {
  let output = "";
  const matched = Promise.withResolvers<boolean>();

  const respond = createResponder(steps);

  const proc = Bun.spawn(["node", CLI, ...args], {
    env: { ...BASE_ENV, ...STILL_ENV, ...env },
    terminal: {
      cols: TERMINAL_COLUMNS,
      data: (_terminal, data) => {
        output += decoder.decode(data, { stream: true });

        respond(output, keyboardOf(proc));

        if (until !== "exit" && until.test(output)) {
          matched.resolve(true);
        }
      },
      // Runs once the terminal has no more output, so none is lost.
      exit: () => {
        matched.resolve(true);
      },
      rows: TERMINAL_ROWS,
    },
  });

  await Promise.race([matched.promise, Bun.sleep(RUN_TIMEOUT_MS)]);

  proc.kill("SIGKILL");
  await proc.exited;
  proc.terminal?.close();

  return output;
};

beforeAll(async () => {
  const exists = await Bun.file(CLI).exists();

  if (!exists) {
    throw new Error(
      `Built CLI not found at ${CLI}. Run: bun run build --filter @docker-doctor/cli`
    );
  }
});

describe("interactive scan summary", () => {
  test(
    "reports the file count and the duration, with no worker count",
    async () => {
      const output = await runOnTerminal([fixture("multi-file")], SCAN_SUMMARY);
      const summary = SCAN_SUMMARY.exec(output)?.groups;

      expect(summary?.count).toBe("2");
      expect(summary?.noun).toBe("files");
      expect(summary?.rest).toBe("");
      expect(output).not.toContain("workers");
    },
    TEST_TIMEOUT_MS
  );

  test(
    "says 1 file for a single file",
    async () => {
      const output = await runOnTerminal([fixture("with-error")], SCAN_SUMMARY);
      const summary = SCAN_SUMMARY.exec(output)?.groups;

      expect(summary?.count).toBe("1");
      expect(summary?.noun).toBe("file");
    },
    TEST_TIMEOUT_MS
  );
});

const colorFor = async (env: Record<string, string>): Promise<boolean> => {
  const output = await runOnTerminal([fixture("multi-file")], SCORE_BOX, env);

  // Without a rendered report there is nothing to judge, so fail instead of
  // reporting "no color".
  expect(output).toMatch(SCORE_BOX);

  return COLOR_SEQUENCE.test(output);
};

describe("interactive color", () => {
  test(
    "FORCE_COLOR alone colors the report",
    async () => {
      expect(await colorFor({ FORCE_COLOR: "1" })).toBe(true);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "NO_COLOR turns color off even when FORCE_COLOR asks for it",
    async () => {
      expect(await colorFor({ FORCE_COLOR: "1", NO_COLOR: "1" })).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "NO_COLOR counts whatever its value is",
    async () => {
      expect(await colorFor({ FORCE_COLOR: "1", NO_COLOR: "0" })).toBe(false);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "an empty NO_COLOR is ignored",
    async () => {
      expect(await colorFor({ FORCE_COLOR: "1", NO_COLOR: "" })).toBe(true);
    },
    TEST_TIMEOUT_MS
  );
});

describe("prompts in CI", () => {
  test.each(["true", "1"])(
    "CI=%s ends by itself after the report, with no question",
    async (ci) => {
      let output = "";

      const proc = Bun.spawn(["node", CLI, fixture("with-error")], {
        env: { ...BASE_ENV, CI: ci },
        terminal: {
          cols: TERMINAL_COLUMNS,
          data: (_terminal, data) => {
            output += decoder.decode(data, { stream: true });
          },
          rows: TERMINAL_ROWS,
        },
      });

      const exitCode = await Promise.race([
        proc.exited,
        Bun.sleep(RUN_TIMEOUT_MS),
      ]);

      proc.kill("SIGKILL");
      await proc.exited;
      proc.terminal?.close();

      expect(output).not.toMatch(WORKFLOW_PROMPT);
      expect(exitCode).toBe(1);
    },
    TEST_TIMEOUT_MS
  );

  test.each(["", "0", "false"])(
    "CI=%j still asks",
    async (ci) => {
      const output = await runOnTerminal(
        [fixture("with-error")],
        WORKFLOW_PROMPT,
        { CI: ci }
      );

      expect(output).toMatch(WORKFLOW_PROMPT);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "install without --agent asks for one by flag and writes nothing",
    async () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-install-ci-"));
      let output = "";

      try {
        const home = path.join(temp, "home");
        const project = path.join(temp, "project");

        for (const dir of [home, project]) {
          fs.mkdirSync(dir);
        }

        const proc = Bun.spawn(["node", CLI, "install"], {
          cwd: project,
          env: {
            ...BASE_ENV,
            CI: "true",
            CLAUDE_CONFIG_DIR: "",
            CODEX_HOME: "",
            HOME: home,
            XDG_CONFIG_HOME: path.join(home, ".config"),
          },
          terminal: {
            cols: TERMINAL_COLUMNS,
            data: (_terminal, data) => {
              output += decoder.decode(data, { stream: true });
            },
            rows: TERMINAL_ROWS,
          },
        });

        const exitCode = await Promise.race([
          proc.exited,
          Bun.sleep(RUN_TIMEOUT_MS),
        ]);

        proc.kill("SIGKILL");
        await proc.exited;
        proc.terminal?.close();

        expect(output).toContain("pass --agent");
        expect(exitCode).toBe(1);
        expect(fs.readdirSync(home)).toEqual([]);
        expect(fs.readdirSync(project)).toEqual([]);
      } finally {
        fs.rmSync(temp, { force: true, recursive: true });
      }
    },
    TEST_TIMEOUT_MS
  );
});

// Every agent the CLI can launch, so a wrong pick never reaches a real one.
const AGENT_COMMANDS = ["claude", "codex", "cursor-agent"];

// Records its own name and its arguments, one per line, in the directory it
// starts in, and the mode of the terminal it gets.
const FAKE_AGENT =
  '#!/bin/sh\nprintf "%s\\n" "$(basename "$0")" "$@" > launched.txt\nstty -a > terminal.txt\n';

// Picks Claude Code in the menu and answers the launch question. The home
// and the project are temporary, so no real skill directory is touched.
const answerLaunchPrompt = async (
  keys: readonly string[],
  prepare?: (project: string) => void
) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-launch-"));

  try {
    const bin = path.join(temp, "bin");
    const home = path.join(temp, "home");
    const project = path.join(temp, "project");
    const marker = path.join(project, "launched.txt");

    for (const dir of [bin, home]) {
      fs.mkdirSync(dir);
    }

    fs.cpSync(fixture("with-error"), project, { recursive: true });
    prepare?.(project);

    for (const command of AGENT_COMMANDS) {
      fs.writeFileSync(path.join(bin, command), FAKE_AGENT, { mode: 0o755 });
    }

    const output = await runOnTerminal(
      [project],
      "exit",
      {
        HOME: home,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      },
      [
        { keys: ["\r"], when: WORKFLOW_PROMPT },
        { keys: ["\r"], when: HANDOFF_MENU },
        { keys, when: LAUNCH_PROMPT },
      ]
    );

    const mode = path.join(project, "terminal.txt");

    return {
      agentTerminal: fs.existsSync(mode) ? fs.readFileSync(mode, "utf-8") : "",
      launched: fs.existsSync(marker)
        ? fs.readFileSync(marker, "utf-8").split("\n")
        : null,
      output,
    };
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
};

describe("agent handoff", () => {
  test(
    "names a detected agent in the menu after the scan",
    async () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-handoff-"));

      try {
        const bin = path.join(temp, "bin");
        const home = path.join(temp, "home");

        for (const dir of [bin, home]) {
          fs.mkdirSync(dir);
        }

        fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\n", {
          mode: 0o755,
        });

        const output = await runOnTerminal(
          [fixture("with-error")],
          HANDOFF_MENU,
          {
            CLAUDE_CONFIG_DIR: "",
            CODEX_HOME: "",
            HOME: home,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          },
          [{ keys: ["\r"], when: WORKFLOW_PROMPT }]
        );

        expect(output).toContain("What would you like to do next?");
        expect(output).toContain("Claude Code");
        expect(output).not.toContain(NO_CONFIG_NOTE);
      } finally {
        fs.rmSync(temp, { force: true, recursive: true });
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    "says nothing about --no-config when no agent is on PATH",
    async () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-no-agent-"));

      try {
        const bin = path.join(temp, "bin");
        const home = path.join(temp, "home");

        for (const dir of [bin, home]) {
          fs.mkdirSync(dir);
        }

        // PATH holds only node, so the machine's own agents stay hidden.
        fs.symlinkSync(Bun.which("node") ?? "node", path.join(bin, "node"));

        const output = await runOnTerminal(
          [fixture("with-error"), "--no-config"],
          /Skip/u,
          { CLAUDE_CONFIG_DIR: "", CODEX_HOME: "", HOME: home, PATH: bin },
          [{ keys: ["\r"], when: WORKFLOW_PROMPT }]
        );

        expect(output).toContain("Copy prompt to clipboard");
        expect(output).not.toContain(NO_CONFIG_NOTE);
      } finally {
        fs.rmSync(temp, { force: true, recursive: true });
      }
    },
    TEST_TIMEOUT_MS
  );

  test(
    "offers no agent after --no-config and says why",
    async () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-no-config-"));

      try {
        const bin = path.join(temp, "bin");
        const home = path.join(temp, "home");

        for (const dir of [bin, home]) {
          fs.mkdirSync(dir);
        }

        for (const command of AGENT_COMMANDS) {
          fs.writeFileSync(path.join(bin, command), FAKE_AGENT, {
            mode: 0o755,
          });
        }

        const output = await runOnTerminal(
          [fixture("with-error"), "--no-config"],
          /Skip/u,
          {
            CLAUDE_CONFIG_DIR: "",
            CODEX_HOME: "",
            HOME: home,
            PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          },
          [{ keys: ["\r"], when: WORKFLOW_PROMPT }]
        );

        expect(output).toContain("What would you like to do next?");
        expect(output).toContain("Copy prompt to clipboard");
        expect(output).toContain(NO_CONFIG_NOTE);
        expect(output).not.toMatch(/Claude Code|Codex|Cursor/u);
      } finally {
        fs.rmSync(temp, { force: true, recursive: true });
      }
    },
    TEST_TIMEOUT_MS
  );

  test.each([
    ["n", ["n", "\r"]],
    ["Enter alone", ["\r"]],
  ])(
    "%s at the launch question prints the prompt and starts no agent",
    async (_answer, keys) => {
      const { launched, output } = await answerLaunchPrompt(keys);

      expect(output).toMatch(LAUNCH_PROMPT);
      expect(output).toContain("Agent prompt");
      expect(output).toContain("Docker Doctor issues");
      expect(launched).toBeNull();
    },
    TEST_TIMEOUT_MS
  );

  test(
    "y at the launch question starts the agent with the prompt",
    async () => {
      const { agentTerminal, launched, output } = await answerLaunchPrompt([
        "y",
        "\r",
      ]);

      expect(output).toMatch(LAUNCH_PROMPT);
      expect(output).not.toContain("Agent prompt");
      expect(launched?.slice(0, 2)).toEqual([
        "claude",
        "--dangerously-skip-permissions",
      ]);
      expect(launched?.[2]).toContain("Docker Doctor issues");
      // Raw mode shows both with a minus sign.
      expect(agentTerminal).toMatch(/ icanon /u);
      expect(agentTerminal).toMatch(/ echo /u);
    },
    TEST_TIMEOUT_MS
  );
});

const CURSOR_STATE = new RegExp(`${ESCAPE}\\[\\?25(?<state>[hl])`, "gu");
const INSTALL_QUESTION = /enter to confirm/u;
const PASTED_YES = `${ESCAPE}[200~${"y\rlorem ipsum\r".repeat(700)}${ESCAPE}[201~`;

// The CLI takes `stty` from fixed folders, so no PATH can replace it. This
// puts the file beside it in its place, whether that is there or not.
const REPLACE_STTY = `
  const childProcess = require("node:child_process");
  const fs = require("node:fs");
  const { existsSync } = fs;
  const { spawnSync } = childProcess;
  const stty = require("node:path").join(__dirname, "stty");
  const pick = (file) => (/^[/].*[/]stty$/.test(file) ? stty : file);

  fs.existsSync = (file) => existsSync(pick(file));
  childProcess.spawnSync = (file, ...rest) => spawnSync(pick(file), ...rest);
  require("node:module").syncBuiltinESMExports();
`;

// Runs the CLI in a temporary home and project, with every agent it could
// launch replaced by a fake one, and takes each step once its text shows.
const runInTempProject = async (
  args: string[],
  steps: readonly Step[],
  env: Record<string, string> = {},
  {
    columns = TERMINAL_COLUMNS,
    program = ["node", CLI],
    stty,
  }: {
    readonly columns?: number;
    readonly program?: readonly string[];
    // A script that the CLI runs in place of the real one, or null for none.
    readonly stty?: string | null;
  } = {}
) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-rat-"));

  try {
    const bin = path.join(temp, "bin");
    const home = path.join(temp, "home");
    const project = path.join(temp, "project");

    for (const dir of [bin, home]) {
      fs.mkdirSync(dir);
    }

    fs.cpSync(fixture("with-error"), project, { recursive: true });

    for (const command of AGENT_COMMANDS) {
      fs.writeFileSync(path.join(bin, command), FAKE_AGENT, { mode: 0o755 });
    }

    const replacement = path.join(temp, "stty.cjs");
    fs.writeFileSync(replacement, stty === undefined ? "" : REPLACE_STTY);

    if (stty !== undefined && stty !== null) {
      fs.writeFileSync(path.join(temp, "stty"), `#!/bin/sh\n${stty}\n`, {
        mode: 0o755,
      });
    }

    const filesBefore = fs.readdirSync(project);
    let output = "";

    const respond = createResponder(steps);
    const ended = Promise.withResolvers<null>();

    const proc = Bun.spawn([...program, ...args], {
      cwd: project,
      env: {
        ...BASE_ENV,
        ...STILL_ENV,
        CLAUDE_CONFIG_DIR: "",
        CODEX_HOME: "",
        HOME: home,
        NODE_OPTIONS: `--require ${replacement}`,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        TERM: "xterm-256color",
        XDG_CONFIG_HOME: path.join(home, ".config"),
        ...env,
      },
      terminal: {
        cols: columns,
        data: (_terminal, data) => {
          output += decoder.decode(data, { stream: true });
          respond(output, keyboardOf(proc));
        },
        exit: () => {
          ended.resolve(null);
        },
        rows: TERMINAL_ROWS,
      },
      timeout: RUN_TIMEOUT_MS,
    });

    const exitCode = await proc.exited;
    await ended.promise;
    proc.terminal?.close();

    return {
      cursorShown:
        [...output.matchAll(CURSOR_STATE)].at(-1)?.groups?.state !== "l",
      exitCode,
      newFiles: fs
        .readdirSync(project)
        .filter((file) => !filesBefore.includes(file)),
      output,
    };
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
};

const placesAsked = async (): Promise<string[]> => {
  const { output } = await runInTempProject(
    ["."],
    [{ keys: ["\u0004"], when: WORKFLOW_PROMPT }]
  );

  return [...output.matchAll(CURSOR_QUERY)].map(
    (query) => query.groups?.place ?? ""
  );
};

describe("replies that the terminal did not send", () => {
  test(
    "two runs do not ask in the same places",
    async () => {
      const [first, second] = await Promise.all([placesAsked(), placesAsked()]);

      expect(first.length).toBeGreaterThan(1);
      expect(first).not.toEqual(second);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "one in the input ends the questions and keeps the exit code of the scan",
    async () => {
      const forged = [19, 20, 21, 22].map((column) => `${ESCAPE}[5;${column}R`);

      const { cursorShown, exitCode, newFiles, output } =
        await runInTempProject(
          ["."],
          [{ keys: [`${forged.join("")}y`, "\r"], when: WORKFLOW_PROMPT }]
        );

      expect({ cursorShown, exitCode, newFiles }).toEqual({
        cursorShown: true,
        exitCode: 1,
        newFiles: [],
      });
      expect(output).toContain("A reply from the terminal was wrong");
    },
    TEST_TIMEOUT_MS
  );
});

describe("a run in the background", () => {
  test(
    "prints its report, asks nothing and is not stopped",
    async () => {
      let output = "";
      const ended = Promise.withResolvers<null>();

      const proc = Bun.spawn(
        [
          "bash",
          "-c",
          `set -m; node "$CLI" "$PROJECT" & wait $!; echo "ended with $?"`,
        ],
        {
          env: {
            ...BASE_ENV,
            ...STILL_ENV,
            CLI,
            PROJECT: fixture("with-error"),
            TERM: "xterm-256color",
          },
          terminal: {
            cols: TERMINAL_COLUMNS,
            data: (_terminal, data) => {
              output += decoder.decode(data, { stream: true });
            },
            exit: () => {
              ended.resolve(null);
            },
            rows: TERMINAL_ROWS,
          },
          timeout: RUN_TIMEOUT_MS,
        }
      );

      await proc.exited;
      await ended.promise;
      proc.terminal?.close();

      expect(output).toMatch(SCORE_BOX);
      expect(output).not.toMatch(WORKFLOW_PROMPT);
      expect(output).toContain("ended with 1");
    },
    TEST_TIMEOUT_MS
  );
});

// Twice the time that a link takes for one way.
const ROUND_TRIP_MS = 200;
const FIRST_QUERY = `${ESCAPE}[6n`;
const NEXT_READS = /next reads/u;

// What is left in the terminal, once a late reply had the time to come.
const READ_WHAT_IS_LEFT = `echo "next reads"; IFS= read -r left; printf "left [%s]\\n" "$left" | cat -v`;

const sendLate = (
  terminal: Bun.Terminal,
  text: string,
  milliseconds: number
): void => {
  setTimeout(() => {
    if (!terminal.closed) {
      terminal.write(text);
    }
  }, milliseconds);
};

// Node loads this before the CLI, and again before the thread that scans. The
// scan reads the Dockerfile once a key or a signal has come, so on a busy
// machine it does not end before that. Only the main thread gets those, so it
// tells the other one.
const HOLD_THE_SCAN = `
  const fs = require("node:fs/promises");
  const { BroadcastChannel, isMainThread } = require("node:worker_threads");
  const channel = new BroadcastChannel("go on");

  if (isMainThread) {
    const goOn = () => channel.postMessage(null);
    channel.unref();

    for (const name of ["SIGCONT", "SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"]) {
      process.once(name, goOn);
    }

    // Unlike "on", this does not start to read.
    process.stdin.prependListener("data", goOn);
  } else {
    const { readFile } = fs;
    const { promise, resolve } = Promise.withResolvers();

    channel.onmessage = () => {
      channel.close();
      resolve();
    };

    fs.readFile = async (file, ...options) => {
      if (String(file).endsWith("Dockerfile")) {
        await promise;
      }

      return await readFile(file, ...options);
    };
  }
`;

interface ShellRun {
  readonly script: string;
  // Sent before the CLI starts.
  readonly typedAhead?: string;
  // Runs once the scan has started. It has to send a key or a signal, which the
  // scan waits for.
  readonly inScan?: (project: string, terminal?: Bun.Terminal) => void;
  // Runs after each piece of output, before the replies to it.
  readonly onOutput?: (output: string, terminal: Bun.Terminal) => void;
  // Runs once a query is on its way to the terminal.
  readonly whenAsked?: (project: string, terminal?: Bun.Terminal) => void;
}

// Runs a script that calls `docker-doctor` over a slow link, in a project with
// one Dockerfile and next to an empty folder.
const runInShell = async ({
  inScan,
  onOutput,
  script,
  typedAhead,
  whenAsked,
}: ShellRun) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-shell-"));

  try {
    const project = path.join(temp, "project");

    for (const name of ["empty", "home"]) {
      fs.mkdirSync(path.join(temp, name));
    }

    fs.cpSync(fixture("with-error"), project, { recursive: true });

    const hold = path.join(temp, "hold.cjs");
    fs.writeFileSync(hold, inScan === undefined ? "" : HOLD_THE_SCAN);

    let output = "";
    let answered = 0;
    let hasAsked = false;
    let isScanning = false;
    let isNextReady = false;
    const ended = Promise.withResolvers<null>();

    const proc = Bun.spawn(
      ["sh", "-c", `docker_doctor() { node "$CLI" "$@"; }\n${script}`],
      {
        cwd: project,
        env: {
          ...BASE_ENV,
          ...STILL_ENV,
          CLI,
          HOME: path.join(temp, "home"),
          NODE_OPTIONS: `--require ${hold}`,
          TERM: "xterm-256color",
        },
        terminal: {
          cols: TERMINAL_COLUMNS,
          data: (terminal, data) => {
            output += decoder.decode(data, { stream: true });
            onOutput?.(output, terminal);

            const queries = [...output.matchAll(CURSOR_QUERY)].slice(answered);
            answered += queries.length;

            sendLate(
              terminal,
              queries
                .map(({ groups }) => `${ESCAPE}[${groups?.place}R`)
                .join(""),
              ROUND_TRIP_MS
            );

            if (!isScanning && output.includes(SCAN_STARTED)) {
              isScanning = true;
              inScan?.(project, terminal);
            }

            if (!hasAsked && output.includes(FIRST_QUERY)) {
              hasAsked = true;
              whenAsked?.(project, terminal);
            }

            if (!isNextReady && NEXT_READS.test(output)) {
              isNextReady = true;
              sendLate(terminal, "\r", ROUND_TRIP_MS * 2);
            }
          },
          exit: () => {
            ended.resolve(null);
          },
          rows: TERMINAL_ROWS,
        },
        timeout: RUN_TIMEOUT_MS,
      }
    );

    if (typedAhead !== undefined) {
      proc.terminal?.write(typedAhead);
    }

    await proc.exited;
    await ended.promise;
    proc.terminal?.close();

    return { output };
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
};

describe("a run that has nothing to ask", () => {
  test.each([
    ["a wrong folder", "../nope"],
    ["a config that is not there", ". --config nope.json"],
    ["a report that is not there", ". --baseline nope.json"],
    ["a folder with nothing to scan", "../empty"],
    ["an unknown flag", "--nope"],
    ["rules list", "rules list"],
    ["install --agent", "install --agent nope"],
  ])(
    "%s leaves the terminal and what was typed ahead alone",
    async (_name, args) => {
      const { output } = await runInShell({
        script: `docker_doctor ${args}; IFS= read -r next; echo "next reads [$next]"`,
        typedAhead: "echo next\r",
      });

      expect(output).toContain("next reads [echo next]");
      expect(output).not.toContain(FIRST_QUERY);
      expect(output).not.toContain(SCAN_STARTED);
    },
    TEST_TIMEOUT_MS
  );
});

test(
  "Enter on its way while the question is drawn does not answer it",
  async () => {
    const typed: string[] = [];

    const { output } = await runInShell({
      onOutput: (text, terminal) => {
        if (typed.length === 0 && WORKFLOW_PROMPT.test(text)) {
          typed.push("\r");
          terminal.write("\r");
        } else if (typed.length === 1 && /came too early|do next/u.test(text)) {
          typed.push("\u0003");
          terminal.write("\u0003");
        }
      },
      script: "docker_doctor .",
    });

    expect(output).toContain("Keys that came too early were dropped");
    expect(output).not.toContain("What would you like to do next?");
  },
  TEST_TIMEOUT_MS
);

describe("the end of a run over a link of 200 ms", () => {
  const MOMENTS = ["inScan", "whenAsked"] as const;

  const KEYS = [
    ["\u0003", 130],
    ["\u001C", 131],
    // Before the stop, which waits for the reply.
    ["\u001A\u0003", 130],
  ] as const;

  test.each(
    MOMENTS.flatMap((moment) =>
      KEYS.map(([keys, code]) => [keys, moment, code] as const)
    )
  )(
    "leaves nothing for the shell after %j %s",
    async (keys, moment, code) => {
      const { output } = await runInShell({
        // The shell lives on, as the one that a person types in does.
        script: `trap : INT QUIT; docker_doctor .; echo "code $?"; ${READ_WHAT_IS_LEFT}`,
        [moment]: (_project: string, terminal?: Bun.Terminal) => {
          terminal?.write(keys);
        },
      });

      expect(output).toContain(`code ${code}`);
      expect(output).toContain("left []");
      expect(SCORE_BOX.test(output)).toBe(moment === "whenAsked");
    },
    TEST_TIMEOUT_MS
  );

  const SIGNALS = [
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const;

  test.each(
    MOMENTS.flatMap((moment) =>
      SIGNALS.map(([signal, code]) => [signal, moment, code] as const)
    )
  )(
    "leaves nothing for the shell after %s %s",
    async (signal, moment, code) => {
      const { output } = await runInShell({
        script: `sh -c 'echo $$ > pid.txt; exec node "$CLI" .'; echo "code $?"; ${READ_WHAT_IS_LEFT}`,
        [moment]: (project: string) => {
          const pid = fs.readFileSync(path.join(project, "pid.txt"), "utf-8");
          process.kill(Number(pid), signal);
        },
      });

      expect(output).toContain(`code ${code}`);
      expect(output).toContain("left []");
      expect(SCORE_BOX.test(output)).toBe(moment === "whenAsked");
    },
    TEST_TIMEOUT_MS
  );
});

const LISTEN = `
  const signals = [];

  for (const name of ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM", "SIGTSTP"]) {
    process.on(name, () => signals.push(name));
  }
`;

// A signal that was sent before this call is in \`signals\` after two turns.
const SETTLE = `
  const settle = (done) => setImmediate(() => setImmediate(done));
`;

const BYSTANDER = `
  ${LISTEN}
  ${SETTLE}
  process.on("message", () => {
    settle(() => process.send(signals, () => process.disconnect()));
  });
  process.send("ready");
`;

// Opens no session of its own, as a test runner or an editor that starts the
// CLI on a terminal it made. The CLI and a worker beside it are in its group.
const OPENER = `
  const { spawn } = require("node:child_process");
  ${LISTEN}
  ${SETTLE}
  const worker = spawn("node", ["-e", process.env.BYSTANDER], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });

  worker.once("message", () => {
    const cli = spawn("node", process.argv.slice(1), { stdio: "inherit" });

    cli.on("exit", (code, signal) => {
      worker.once("message", (bystander) => {
        settle(() => {
          const result = { bystander, code, opener: signals, signal };
          console.log("RESULT " + JSON.stringify(result));
        });
      });
      worker.send("end");
    });
  });
`;

// The new session has no controlling terminal, only one as its input.
const OUTSIDE_THE_SESSION = `
  require("node:child_process").spawn(
    "node",
    ["-e", process.env.OPENER, ...process.argv.slice(1)],
    { detached: true, stdio: "inherit" }
  );
`;

// Listens to no signal, so one would end it.
const RAW_PARENT = `
  const { spawn, spawnSync } = require("node:child_process");
  const mode = () =>
    spawnSync("stty", ["-g"], { stdio: ["inherit", "pipe", "inherit"] })
      .stdout.toString().trim();

  process.stdin.setRawMode(true);
  const before = mode();

  spawn("node", process.argv.slice(1), { stdio: "inherit" })
    .on("exit", (code, signal) => {
      const isModeKept = mode() === before;
      console.log("RESULT " + JSON.stringify({ code, isModeKept, signal }));
      process.exit();
    });
`;

// Waits for the CLI and ends as it does, like npm.
const PARENT = `
  process.on("SIGINT", () => undefined);
  require("node:child_process")
    .spawn("node", process.argv.slice(1), { stdio: "inherit" })
    .on("exit", (code) => process.exit(code));
`;

const CTRL_C = { keys: ["\u0003"] };
const AT_THE_SPINNER = { inScan: true, when: /\[\?2004h/u };
const PASS_THE_WORKFLOW = { keys: ["\r"], when: WORKFLOW_PROMPT };
const PICK_THE_AGENT = { keys: ["\r"], when: HANDOFF_MENU };

describe("Ctrl-C while the CLI holds the terminal", () => {
  // 0.13.1 ends the same way at every question.
  test.each([
    ["the spinner", ".", [{ ...CTRL_C, ...AT_THE_SPINNER }]],
    ["the workflow question", ".", [{ ...CTRL_C, when: WORKFLOW_PROMPT }]],
    ["the menu", ".", [PASS_THE_WORKFLOW, { ...CTRL_C, when: HANDOFF_MENU }]],
    [
      "the launch question",
      ".",
      [PASS_THE_WORKFLOW, PICK_THE_AGENT, { ...CTRL_C, when: LAUNCH_PROMPT }],
    ],
    [
      "the install question",
      "install",
      [{ ...CTRL_C, when: INSTALL_QUESTION }],
    ],
  ])(
    "at %s exits 130 and sends no signal to the programs beside it",
    async (_name, arg, steps) => {
      const { output } = await runInTempProject(
        [arg],
        steps,
        { BYSTANDER, OPENER },
        { program: ["node", "-e", OUTSIDE_THE_SESSION, CLI] }
      );

      expect(output).toContain(
        'RESULT {"bystander":[],"code":130,"opener":[],"signal":null}'
      );
    },
    TEST_TIMEOUT_MS
  );

  test.each([
    ["the spinner", AT_THE_SPINNER],
    ["a question", { when: WORKFLOW_PROMPT }],
  ])(
    "at %s leaves a parent in raw mode alive and in its mode",
    async (_name, moment) => {
      const { output } = await runInTempProject(
        ["."],
        [{ ...CTRL_C, ...moment }],
        {},
        { program: ["node", "-e", RAW_PARENT, CLI] }
      );

      expect(output).toContain(
        'RESULT {"code":130,"isModeKept":true,"signal":null}'
      );
    },
    TEST_TIMEOUT_MS
  );

  test.each(["inScan", "whenAsked"] as const)(
    "ends the script around it %s, and the terminal is as it was",
    async (moment) => {
      const { output } = await runInShell({
        script: `trap : INT; before=$(stty -g); sh -c 'node "$CLI" .; echo "next runs"'; echo "script ended with $?"; [ "$before" = "$(stty -g)" ] && echo "same mode"`,
        [moment]: (_project: string, terminal?: Bun.Terminal) => {
          terminal?.write("\u0003");
        },
      });

      expect(output).toContain("script ended with 130");
      expect(output).not.toContain("next runs");
      expect(output).toContain("same mode");
    },
    TEST_TIMEOUT_MS
  );
});

// Says whether the script goes on, which it does not after a signal.
const SCRIPT = [
  "sh",
  "-c",
  `before=$(stty -g); node "$CLI" "$@"; echo "next after $?"; [ "$before" = "$(stty -g)" ] && echo "same mode"`,
  "sh",
];

const END_INPUT = { keys: ["\u0004"] };

// Both could be run by their name alone.
const PLANT = `
  for name in ps stty; do
    mkdir -p "$BIN"
    printf '#!/bin/sh\\ntouch "$0.ran"\\nexec /bin/%s "$@"\\n' "$name" > "$BIN/$name"
    chmod +x "$BIN/$name"
  done

  export PATH="$PWD/$BIN:$PATH"
`;

describe("a program that the project or PATH puts in place of stty", () => {
  const RUNS = [
    [
      ".",
      [
        PASS_THE_WORKFLOW,
        PICK_THE_AGENT,
        { ...END_INPUT, when: LAUNCH_PROMPT },
      ],
    ],
    [
      ". --no-config",
      [PASS_THE_WORKFLOW, { ...END_INPUT, when: /do next\?/u }],
    ],
    ["install", [{ ...END_INPUT, when: INSTALL_QUESTION }]],
  ] as const;

  // `npm run` puts the first of them in front.
  test.each(
    ["node_modules/.bin", "../tools"].flatMap((bin) =>
      RUNS.map(([args, steps]) => [bin, args, steps] as const)
    )
  )(
    "does not run from %s with %s",
    async (bin, args, steps) => {
      const { output } = await runInTempProject(
        [`${PLANT} node "$CLI" ${args}; echo "planted:" $(ls "$BIN") "."`],
        steps,
        { BIN: bin, CLI },
        { program: ["sh", "-c"] }
      );

      expect(output).toContain(FIRST_QUERY);
      expect(output).toContain("planted: ps stty .");
    },
    TEST_TIMEOUT_MS
  );
});

describe("stty", () => {
  // Node sets the mode back itself, but only at the exit.
  test(
    "that cannot set the mode back says so before the agent starts",
    async () => {
      const { output } = await runInTempProject(
        ["."],
        [
          PASS_THE_WORKFLOW,
          PICK_THE_AGENT,
          { keys: ["y", "\r"], when: LAUNCH_PROMPT },
        ],
        { CLI },
        {
          program: SCRIPT,
          stty: `case "$*" in *icanon* | -g) exec stty "$@" ;; esac; exit 1`,
        }
      );

      expect(output).toMatch(/could not be set back.*stty sane.*Handing off/su);
      expect(output).toContain("same mode");
    },
    TEST_TIMEOUT_MS
  );

  test.each([
    ["is not there", null],
    ["fails", "exit 1"],
    ["fails to set the mode", `[ $# -gt 1 ] && exit 1; exec stty "$@"`],
    ["hangs", "exec sleep 60"],
    ["is stopped at once", "kill -STOP $$"],
  ])(
    "that %s leaves Ctrl-C to the CLI, which ends alone",
    async (_name, stty) => {
      const { output } = await runInTempProject(
        ["."],
        [{ ...CTRL_C, when: WORKFLOW_PROMPT }],
        { CLI },
        { program: SCRIPT, stty }
      );

      expect(output).toContain("next after 130");
      expect(output).toContain("same mode");
    },
    TEST_TIMEOUT_MS
  );

  test.each([
    ["hangs", "exec sleep 60"],
    ["is stopped at once", "kill -STOP $$"],
  ])(
    "that %s when it sets the mode back does not keep Ctrl-Z from the job",
    async (_name, hang) => {
      const { output } = await runInTempProject(
        [`set -m; node "$CLI" .; echo "stopped $?"; fg; echo "ended $?"`],
        [
          { keys: ["\u001A"], when: WORKFLOW_PROMPT },
          { ...CTRL_C, when: /stopped \d+/u },
        ],
        { CLI },
        {
          program: ["bash", "-c"],
          stty: `case "$*" in *icanon* | -g) exec stty "$@" ;; esac; ${hang}`,
        }
      );

      expect(output).toContain(`stopped ${128 + os.constants.signals.SIGTSTP}`);
      expect(output).toContain("ended 130");
    },
    TEST_TIMEOUT_MS
  );

  test.each([
    ["CI=1", { CI: "1" }, ""],
    ["TERM=dumb", { TERM: "dumb" }, ""],
    ["piped output", {}, " | cat"],
    ["piped input", {}, " < /dev/null"],
    ["--json", {}, " --json"],
  ])(
    "does not run with %s",
    async (_name, env, rest) => {
      const { newFiles, output } = await runInTempProject(
        [`node "$CLI" .${rest}; echo ended`],
        [],
        { CLI, ...env },
        { program: ["sh", "-c"], stty: "echo run >> stty.txt; exit 1" }
      );

      expect(output).toContain("ended");
      expect(newFiles).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );
});

test.each([
  ["a job of the shell", `node "$CLI" .`],
  ["a job of the shell in a program", `node -e '${PARENT}' "$CLI" .`],
])(
  "Ctrl-Z during a scan stops %s, and the scan ends after fg",
  async (_name, job) => {
    const { output } = await runInShell({
      inScan: (_project, terminal) => {
        terminal?.write("\u001A");
      },
      script: `before=$(stty -g); set -m; ${job}; echo "stopped $?"; [ "$before" = "$(stty -g)" ] && echo "same mode"; fg; echo "ended $?"`,
      whenAsked: (_project, terminal) => {
        terminal?.write("\u0003");
      },
    });

    const [scan, rest] = output.split(/stopped \d+/u);

    expect(scan).not.toMatch(SCORE_BOX);
    expect(rest).toContain("same mode");
    expect(rest).toMatch(SCORE_BOX);
    expect(rest).toContain("ended 130");
  },
  TEST_TIMEOUT_MS
);

// A signal key can throw a reply away that the CLI was just told of. If the CLI
// then waited for it in a read, it would hear no key and no signal any more.
test.skipIf(process.platform !== "linux")(
  "the CLI does not wait in a read at a question",
  async () => {
    const O_NONBLOCK = 0o4000;
    let flags = 0;

    await runInShell({
      script: `sh -c 'echo $$ > pid.txt; exec node "$CLI" .'`,
      whenAsked: (project, terminal) => {
        const pid = fs
          .readFileSync(path.join(project, "pid.txt"), "utf-8")
          .trim();

        const info = fs.readFileSync(`/proc/${pid}/fdinfo/0`, "utf-8");
        const octal = /flags:\s*(?<octal>\d+)/u.exec(info)?.groups?.octal;
        flags = Number.parseInt(octal ?? "0", 8);
        terminal?.write("\u0003");
      },
    });

    expect(Math.floor(flags / O_NONBLOCK) % 2).toBe(1);
  },
  TEST_TIMEOUT_MS
);

describe("Ctrl-Z at a question", () => {
  test.each([
    ["a job of the shell", `node "$CLI" .`],
    // The shell does not wait for the CLI, only for the program.
    ["a job of the shell in a program", `node -e "$PARENT" "$CLI" .`],
  ])(
    "stops %s, and fg asks again",
    async (_name, job) => {
      const { output } = await runInTempProject(
        [`set -m; ${job}; echo "stopped $?"; fg; echo "ended $?"`],
        [
          { keys: ["\u001A"], when: WORKFLOW_PROMPT },
          { ...CTRL_C, when: /stopped \d+/u },
        ],
        { CLI, PARENT },
        { program: ["bash", "-c"] }
      );

      expect(output).toContain(`stopped ${128 + os.constants.signals.SIGTSTP}`);
      expect(output).toContain("ended 130");
    },
    TEST_TIMEOUT_MS
  );

  // The second one can come at any point of the stop. Only a shell that a
  // person types in ignores it when it comes after that.
  test(
    "brings the shell back each time it is pressed twice",
    async () => {
      const PROMPT = "ready> ";
      const QUESTION = "Add Docker Doctor to GitHub Actions?";
      const gaps = [1, 2, 3, 2, 1, 2, 3, 2, 1, 2];
      let output = "";
      let answered = 0;
      let next = PROMPT;
      let seen = 0;
      let command = `node "$CLI" .`;

      const proc = Bun.spawn(["bash", "--norc", "--noprofile", "-i"], {
        cwd: fixture("with-error"),
        env: { ...BASE_ENV, ...STILL_ENV, CLI, HISTFILE: "", PS1: PROMPT },
        killSignal: "SIGKILL",
        terminal: {
          cols: TERMINAL_COLUMNS,
          data: (terminal, data) => {
            output += decoder.decode(data, { stream: true });

            const queries = [...output.matchAll(CURSOR_QUERY)].slice(answered);
            answered += queries.length;

            for (const { groups } of queries) {
              terminal.write(`${ESCAPE}[${groups?.place}R`);
            }

            if (output.split(next).length - 1 <= seen) {
              return;
            }

            if (next === QUESTION) {
              // By then the replies are read, and the stop begins at once.
              sendLate(terminal, "\u001A", 100);
              sendLate(terminal, "\u001A", 100 + (gaps.shift() ?? 0));
              next = PROMPT;
            } else {
              // Ctrl-U clears the line, which can hold the second Ctrl-Z.
              sendLate(terminal, `\u0015${command}\r`, 20);
              command =
                gaps.length > 1 ? "fg" : `kill -9 %1; exec sh -c "exit 7"`;
              next = QUESTION;
            }

            seen = output.split(next).length - 1;
          },
          rows: TERMINAL_ROWS,
        },
        timeout: RUN_TIMEOUT_MS,
      });

      const exitCode = await proc.exited;
      proc.terminal?.close();

      expect({ exitCode, gaps }).toEqual({ exitCode: 7, gaps: [] });
    },
    TEST_TIMEOUT_MS
  );

  // It would stop the CLI alone, and the parent would wait for it for ever.
  test(
    "does nothing when a parent in raw mode started the CLI",
    async () => {
      const { output } = await runInTempProject(
        [`set -m; node -e "$RAW_PARENT" "$CLI" .`],
        [{ keys: ["y", "\u001A", "\u0003"], when: WORKFLOW_PROMPT }],
        { CLI, RAW_PARENT },
        { program: ["bash", "-c"] }
      );

      expect(output).toContain('RESULT {"code":130');
    },
    TEST_TIMEOUT_MS
  );
});

describe("a rough hand at the questions", () => {
  test(
    "10 kB pasted at the first question writes nothing and starts no agent",
    async () => {
      const { exitCode, newFiles } = await runInTempProject(
        ["."],
        [
          { keys: [`${PASTED_YES}\r`, "\r"], when: WORKFLOW_PROMPT },
          { keys: ["k", "\r"], when: /Skip/u },
        ]
      );

      expect(newFiles).toEqual([]);
      expect(exitCode).toBe(1);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "Ctrl-D ends the questions and keeps the exit code of the scan",
    async () => {
      const { cursorShown, exitCode, newFiles } = await runInTempProject(
        ["."],
        [{ keys: ["\u0004"], when: WORKFLOW_PROMPT }]
      );

      expect({ cursorShown, exitCode, newFiles }).toEqual({
        cursorShown: true,
        exitCode: 1,
        newFiles: [],
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    "Ctrl-D at the install question installs nothing and says so",
    async () => {
      const { exitCode, newFiles, output } = await runInTempProject(
        ["install"],
        [{ keys: ["\u0004"], when: INSTALL_QUESTION }]
      );

      expect(newFiles).toEqual([]);
      expect(output).toContain("nothing was installed");
      expect(exitCode).toBe(1);
    },
    TEST_TIMEOUT_MS
  );

  test.each([
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGQUIT", 131],
    ["SIGTERM", 143],
  ] as const)(
    "%s at the install question shows the cursor and exits %i",
    async (signal, code) => {
      const { cursorShown, exitCode, newFiles } = await runInTempProject(
        ["install"],
        [{ signal, when: INSTALL_QUESTION }]
      );

      expect({ cursorShown, exitCode, newFiles }).toEqual({
        cursorShown: true,
        exitCode: code,
        newFiles: [],
      });
    },
    TEST_TIMEOUT_MS
  );

  test(
    "the score animation ends on the box that a still report shows",
    async () => {
      const steps = [{ keys: ["\u0004"], when: WORKFLOW_PROMPT }];
      const still = await runInTempProject(["."], steps);

      const moving = await runInTempProject(["."], steps, {
        // `bun test` sets NODE_ENV, and "test" turns the animation off.
        NODE_ENV: "",
        NO_ANIMATION: "",
      });

      const box = scoreBoxOf(still.output);

      expect(box).toHaveLength(SCORE_BOX_LINES);
      expect(moving.output.split("/ 100").length).toBeGreaterThan(2);
      expect(scoreBoxOf(moving.output)).toEqual(box);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a terminal too narrow for the score box draws it once",
    async () => {
      const { output } = await runInTempProject(
        ["."],
        [{ keys: ["\u0004"], when: WORKFLOW_PROMPT }],
        // `bun test` sets NODE_ENV, and "test" turns the animation off.
        { NODE_ENV: "", NO_ANIMATION: "" },
        { columns: 40 }
      );

      expect(output.split("/ 100")).toHaveLength(2);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "a dumb terminal gets the report, no question and no escape code",
    async () => {
      const { exitCode, output } = await runInTempProject(["."], [], {
        TERM: "dumb",
      });

      expect(output).toMatch(SCORE_BOX);
      expect(output).not.toContain(ESCAPE);
      expect(exitCode).toBe(1);
    },
    TEST_TIMEOUT_MS
  );

  test(
    "says that the skill was not installed before the agent starts",
    async () => {
      const { launched, output } = await answerLaunchPrompt(
        ["y", "\r"],
        (project) => {
          fs.writeFileSync(path.join(project, ".claude"), "");
        }
      );

      const said = output.indexOf("Could not install the docker-doctor skill");

      expect(said).toBeGreaterThan(-1);
      expect(output.indexOf("Handing off to")).toBeGreaterThan(said);
      expect(launched?.[0]).toBe("claude");
    },
    TEST_TIMEOUT_MS
  );
});

describe("a step after the scan that fails", () => {
  test(
    "names a folder with a line break on one line",
    async () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-post-scan-"));

      try {
        const project = path.join(temp, "a\n::error::forged");
        fs.cpSync(fixture("with-error"), project, { recursive: true });
        fs.writeFileSync(path.join(project, ".github"), "");

        const output = await runOnTerminal([project], "exit", {}, [
          { keys: ["y", "\r"], when: WORKFLOW_PROMPT },
        ]);

        const [, reason = ""] = output.split("Post-scan step failed: ");

        expect(reason.split("\n")[0]).toContain("a ::error::forged");
      } finally {
        fs.rmSync(temp, { force: true, recursive: true });
      }
    },
    TEST_TIMEOUT_MS
  );
});

describe("warnings while the spinner runs", () => {
  test(
    "start on a clear line, not after the spinner text",
    async () => {
      const output = await runOnTerminal(
        [fixture("with-unknown-config-keys")],
        SCAN_SUMMARY
      );

      expect(output).toContain("Warning: Unknown rule");
      expect(output).not.toMatch(/[a-z.]Warning:/u);
    },
    TEST_TIMEOUT_MS
  );
});
