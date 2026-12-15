import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

// Runs the github-script of action.yml's status step against a stand-in for
// the GitHub client, so the tests can assert which commit status the step
// publishes without a GitHub runner.
const ACTION_FILE = path.join(import.meta.dir, "..", "action.yml");
const SCRIPT_INDENT = "          ";
const RUN_URL = "https://github.com/o/r/actions/runs/1";
const SHA = "abc123";

// The longest description the GitHub API accepts.
const MAX_DESCRIPTION = 140;

// The block scalar under `script: |` of the step named "Publish commit
// status".
const statusStepScript = (): string => {
  const lines = fs.readFileSync(ACTION_FILE, "utf-8").split("\n");
  const step = lines.indexOf("    - name: Publish commit status");
  const start = lines.indexOf("        script: |", step);

  if (step === -1 || start === -1) {
    throw new Error("action.yml has no status step script");
  }

  const body: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (line !== "" && !line.startsWith(SCRIPT_INDENT)) {
      break;
    }

    body.push(line.slice(SCRIPT_INDENT.length));
  }

  return body.join("\n");
};

interface StatusParams {
  context: string;
  description: string;
  owner: string;
  repo: string;
  sha: string;
  state: string;
  target_url: string;
}

type StepScript = (...args: object[]) => Promise<void>;

const isStepScript = (value: unknown): value is StepScript =>
  typeof value === "function";

// github-script runs the step as the body of an async function with these
// parameters.
const compileStep = (script: string): StepScript => {
  const AsyncFunction = (async () => {
    // An empty async function only lends its constructor.
  }).constructor;

  const step: unknown = Reflect.construct(AsyncFunction, [
    "github",
    "context",
    "core",
    "process",
    script,
  ]);

  if (!isStepScript(step)) {
    throw new Error("the status step did not compile to a function");
  }

  return step;
};

interface RenderOutputs {
  context: string;
  description: string;
  state: string;
}

// What the runner passes on when the render step crashed.
const NO_OUTPUTS: RenderOutputs = { context: "", description: "", state: "" };

const runStatusStep = async (
  eventName: string,
  outputs: RenderOutputs,
  failure?: Error
) => {
  const published: StatusParams[] = [];
  const warnings: string[] = [];

  const createCommitStatus = async (params: StatusParams) => {
    if (failure) {
      throw failure;
    }

    published.push(params);

    return { data: await Promise.resolve({}) };
  };

  await compileStep(statusStepScript())(
    { rest: { repos: { createCommitStatus } } },
    { eventName, repo: { owner: "o", repo: "r" } },
    { warning: (message: string) => warnings.push(message) },
    {
      env: {
        DOCTOR_RUN_URL: RUN_URL,
        DOCTOR_STATUS_CONTEXT: outputs.context,
        DOCTOR_STATUS_DESCRIPTION: outputs.description,
        DOCTOR_STATUS_SHA: SHA,
        DOCTOR_STATUS_STATE: outputs.state,
      },
    }
  );

  return { published, warnings };
};

describe("action.yml status step", () => {
  // Each state is the opposite of the event's fallback, so a step that
  // ignored the render step's state would publish the wrong one.
  test.each([
    ["pull_request", "success"],
    ["push", "error"],
  ])(
    "publishes what the render step decided on %s",
    async (eventName, state) => {
      const { published, warnings } = await runStatusStep(eventName, {
        context: "Docker Doctor (services/api)",
        description: "Score 90/100",
        state,
      });

      expect(published).toEqual([
        {
          context: "Docker Doctor (services/api)",
          description: "Score 90/100",
          owner: "o",
          repo: "r",
          sha: SHA,
          state,
          target_url: RUN_URL,
        },
      ]);
      expect(warnings).toEqual([]);
    }
  );

  test.each([
    ["pull_request", "failure"],
    ["push", "success"],
  ])(
    "publishes a fallback on %s when the render step crashed: %s",
    async (eventName, state) => {
      const { published } = await runStatusStep(eventName, NO_OUTPUTS);

      expect(published).toEqual([
        {
          context: "Docker Doctor",
          description: "Scan could not complete",
          owner: "o",
          repo: "r",
          sha: SHA,
          state,
          target_url: RUN_URL,
        },
      ]);
    }
  );

  test("cuts a description the API would refuse as too long", async () => {
    const kept = "a".repeat(MAX_DESCRIPTION);

    const { published } = await runStatusStep("pull_request", {
      context: "Docker Doctor",
      description: `${kept}b`,
      state: "success",
    });

    expect(published.map((status) => status.description)).toEqual([kept]);
  });

  test("warns and carries on when the API refuses", async () => {
    const { published, warnings } = await runStatusStep(
      "pull_request",
      NO_OUTPUTS,
      new Error("Resource not accessible by integration")
    );

    expect(published).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Resource not accessible by integration");
  });
});
