import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

// Runs the shell of action.yml's last step, which decides whether the job
// fails, so the tests can assert its exit code without a GitHub runner.
const ACTION_FILE = path.join(import.meta.dir, "..", "action.yml");
const RUN_INDENT = "        ";

// The block scalar under `run: |` of the step named "Enforce gate".
const gateStepScript = (): string => {
  const lines = fs.readFileSync(ACTION_FILE, "utf-8").split("\n");
  const step = lines.indexOf("    - name: Enforce gate");
  const start = lines.indexOf("      run: |", step);

  if (step === -1 || start === -1) {
    throw new Error("action.yml has no gate step script");
  }

  const body: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (line !== "" && !line.startsWith(RUN_INDENT)) {
      break;
    }

    body.push(line.slice(RUN_INDENT.length));
  }

  return body.join("\n");
};

// The flags are the ones the runner gives a step with `shell: bash`.
const runGateStep = async (
  eventName: string,
  gateStatus: string
): Promise<number> =>
  await Bun.spawn(
    [
      "bash",
      "--noprofile",
      "--norc",
      "-eo",
      "pipefail",
      "-c",
      gateStepScript(),
    ],
    {
      env: { ...process.env, EVENT_NAME: eventName, GATE_STATUS: gateStatus },
    }
  ).exited;

// The step runs under bash, which Windows runners provide but a Windows
// developer machine may not.
describe.skipIf(process.platform === "win32")("action.yml gate step", () => {
  test("passes a pull request whose gate is 0", async () => {
    expect(await runGateStep("pull_request", "0")).toBe(0);
  });

  test("fails a pull request whose gate is 1", async () => {
    expect(await runGateStep("pull_request", "1")).toBe(1);
  });

  test("fails a pull request when the render step left no gate", async () => {
    expect(await runGateStep("pull_request", "")).toBe(1);
  });

  test.each(["0", "1", ""])(
    "never fails a push, with gate %j",
    async (gateStatus) => {
      expect(await runGateStep("push", gateStatus)).toBe(0);
    }
  );
});
