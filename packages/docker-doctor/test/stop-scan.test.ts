import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Diagnostic } from "@docker-doctor/core";

import { formatTerminal } from "../src/formatters/terminal";

// Runs the built CLI, because the thread that scans is a file of its own in
// the package.

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");

const FILE_COUNT = 1500;
const SERVICES_PER_FILE = 20;

// The rules that check the Compose files together need more than ten seconds
// for this many, so a signal that waits for them comes far too late. One that
// does not ends the process in less than 100 ms on a quiet machine.
const STOP_LIMIT_MS = 3000;
const TIMEOUT_MS = 60_000;

const ESCAPE = String.fromCodePoint(0x1b);
const HIDE_CURSOR = `${ESCAPE}[?25l`;
const SHOW_CURSOR = `${ESCAPE}[?25h`;

// Written once the files are found and before any of them is read.
const FILES_FOUND = `${ESCAPE}[?2004h`;

// By then the first files are read and the rules run.
const INTO_THE_SCAN_MS = 700;

const composeFile = (file: number): string =>
  [
    "services:",
    ...Array.from({ length: SERVICES_PER_FILE }, (_, service) =>
      [
        `  app-${file}-${service}:`,
        "    image: example/app:latest",
        "    environment:",
        `      PUBLIC_URL: http://app-${service}.example.test:8080`,
        "    ports:",
        `      - "${8000 + service}:8080"`,
        "    volumes:",
        "      - ./config:/etc/app:ro",
      ].join("\n")
    ),
  ].join("\n");

let project = "";

beforeAll(() => {
  project = fs.mkdtempSync(path.join(os.tmpdir(), "dd-stop-scan-"));

  for (let file = 0; file < FILE_COUNT; file += 1) {
    const folder = path.join(project, `stack-${file}`);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "compose.yaml"), composeFile(file));
  }
});

afterAll(() => {
  fs.rmSync(project, { force: true, recursive: true });
});

const stopInScan = async (signal: NodeJS.Signals) => {
  let output = "";
  const found = Promise.withResolvers<null>();
  const decoder = new TextDecoder();

  const proc = Bun.spawn(["node", CLI, project], {
    env: { ...process.env, CI: "", TERM: "xterm" },
    terminal: {
      cols: 100,
      data: (_terminal, data) => {
        output += decoder.decode(data, { stream: true });

        if (output.includes(FILES_FOUND)) {
          found.resolve(null);
        }
      },
      rows: 40,
    },
  });

  try {
    await Promise.race([found.promise, proc.exited]);
    await Bun.sleep(INTO_THE_SCAN_MS);
    const sentAt = performance.now();
    proc.kill(signal);
    await proc.exited;

    return {
      code: proc.exitCode,
      milliseconds: performance.now() - sentAt,
      output,
      signal: proc.signalCode,
    };
  } finally {
    proc.kill("SIGKILL");
    proc.terminal?.close();
  }
};

describe.skipIf(process.platform === "win32")("a signal during a scan", () => {
  test.each([
    ["SIGHUP", { code: 129, signal: null }],
    ["SIGINT", { code: 130, signal: null }],
    // The process ends itself by this one, so its parent sees a signal.
    ["SIGQUIT", { code: null, signal: "SIGQUIT" }],
    ["SIGTERM", { code: 143, signal: null }],
  ] as const)(
    "%s ends it at once, with the cursor shown",
    async (signal, end) => {
      const { code, milliseconds, output, ...rest } = await stopInScan(signal);

      expect({ code, signal: rest.signal }).toEqual(end);
      expect(milliseconds).toBeLessThan(STOP_LIMIT_MS);
      expect(output).toContain(HIDE_CURSOR);
      expect(output.lastIndexOf(SHOW_CURSOR)).toBeGreaterThan(
        output.lastIndexOf(HIDE_CURSOR)
      );
      expect(output).not.toContain("Scanned");
    },
    TIMEOUT_MS
  );
});

test("a long list of findings leaves turns for a signal while it prints", async () => {
  const diagnostics: Diagnostic[] = Array.from({ length: 1000 }, (_, i) => ({
    file: "Dockerfile",
    help: "Combine the steps.",
    line: i + 1,
    message: `Finding ${i + 1}.`,
    rule: "docker-doctor/minimize-layers",
    severity: "warning",
  }));

  const printed: string[] = [];

  const log = spyOn(console, "log").mockImplementation((text?: string) => {
    printed.push(text ?? "");
  });

  let printedAtFirstTurn = "";

  setImmediate(() => {
    printedAtFirstTurn = printed.join("\n");
  });

  try {
    await formatTerminal(
      diagnostics,
      50,
      "Needs work",
      { composeFiles: [], dockerfiles: ["Dockerfile"] },
      true
    );
  } finally {
    log.mockRestore();
  }

  expect(printedAtFirstTurn).toContain("Finding 1.");
  expect(printedAtFirstTurn).not.toContain("Finding 1000.");
  expect(printed.join("\n")).toContain("Finding 1000.");
});
