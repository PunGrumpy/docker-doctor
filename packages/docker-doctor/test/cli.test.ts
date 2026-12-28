import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { JsonReport } from "@docker-doctor/core";
import { allRules } from "@docker-doctor/core";

// bunfig.toml runs this file's tests concurrently. Each test waits for a CLI
// process slot, so the burst stays below the CPU count. Twenty Node processes at
// once starve the timing-bounded core tests that turbo runs beside this package.
// The wait counts toward the test timeout, and the default 5 s is too short on a
// one or two core machine. The test script starts only 8 tests at once, because
// with bun's 20 the last ones time out in that queue.
const CLI_TEST_TIMEOUT_MS = 30_000;

// A Bun test timeout does not kill the processes a test started. A hung CLI
// would keep its slot forever and every test queued behind it would time out.
// Bun kills the child itself when it outlives this, which is below the test
// timeout, so the slot is free before the test gives up.
const CLI_PROCESS_TIMEOUT_MS = 20_000;

const MAX_CLI_PROCESSES = Math.max(
  1,
  Math.floor(os.availableParallelism() / 2)
);

setDefaultTimeout(CLI_TEST_TIMEOUT_MS);

let runningCliProcesses = 0;

const waitingForSlot: ((granted: boolean) => void)[] = [];

const acquireCliSlot = async () => {
  if (runningCliProcesses < MAX_CLI_PROCESSES) {
    runningCliProcesses += 1;

    return;
  }

  // A released slot passes straight to the first waiter, so the count stays.
  const { promise, resolve } = Promise.withResolvers<boolean>();
  waitingForSlot.push(resolve);
  await promise;
};

const releaseCliSlot = () => {
  const waiter = waitingForSlot.shift();

  if (waiter) {
    waiter(true);
  } else {
    runningCliProcesses -= 1;
  }
};

const CLI = path.join(import.meta.dir, "..", "dist", "cli.mjs");
const fixture = (name: string) => path.join(import.meta.dir, "fixtures", name);

const isJsonReport = (value: unknown): value is JsonReport =>
  typeof value === "object" &&
  value !== null &&
  "diagnostics" in value &&
  Array.isArray(value.diagnostics);

// Reads the CLI's --json output. A broken report fails here, by name,
// rather than as an undefined field further down the test.
const parseReport = (text: string): JsonReport => {
  const value: unknown = JSON.parse(text);

  if (!isJsonReport(value)) {
    throw new Error(`Not a docker-doctor JSON report: ${text.slice(0, 200)}`);
  }

  return value;
};

const runCli = async (
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {}
) => {
  await acquireCliSlot();

  try {
    const proc = Bun.spawn(["node", CLI, ...args], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : undefined,
      stderr: "pipe",
      stdout: "pipe",
      timeout: CLI_PROCESS_TIMEOUT_MS,
    });

    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    const exitCode = await proc.exited;

    return { exitCode, stderr, stdout };
  } finally {
    releaseCliSlot();
  }
};

beforeAll(async () => {
  const exists = await Bun.file(CLI).exists();

  if (!exists) {
    throw new Error(
      `Built CLI not found at ${CLI}. Run: bun run build --filter @docker-doctor/cli`
    );
  }
});

describe("smoke", () => {
  test("--version exits 0 and prints a semver-like string", async () => {
    const { exitCode, stdout } = await runCli(["--version"]);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);
  });
});

describe("exit codes", () => {
  test("clean fixture with --json exits 0", async () => {
    const { exitCode } = await runCli([fixture("clean"), "--json"]);
    expect(exitCode).toBe(0);
  });

  test("with-error fixture with --json exits 1", async () => {
    const { exitCode } = await runCli([fixture("with-error"), "--json"]);
    expect(exitCode).toBe(1);
  });

  test("clean fixture with --score exits 0", async () => {
    const { exitCode } = await runCli([fixture("clean"), "--score"]);
    expect(exitCode).toBe(0);
  });

  test("rules explain with an unknown rule exits 1 and prints the error", async () => {
    const { exitCode, stderr } = await runCli([
      "rules",
      "explain",
      "docker-doctor/nope",
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("not found");
  });
});

describe("--fail-on", () => {
  test("warning fails a project that has only warnings", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("low-score-no-errors"),
      "--json",
      "--fail-on",
      "warning",
    ]);

    expect(exitCode).toBe(1);
    expect(
      parseReport(stdout).diagnostics.every((d) => d.severity === "warning")
    ).toBe(true);
  });

  test("info fails a project that has only info findings, and warning passes it", async () => {
    const info = await runCli([
      fixture("clean"),
      "--score",
      "--fail-on",
      "info",
    ]);

    const warning = await runCli([
      fixture("clean"),
      "--score",
      "--fail-on",
      "warning",
    ]);

    expect(info.exitCode).toBe(1);
    expect(Number.isInteger(Number(info.stdout.trim()))).toBe(true);
    expect(warning.exitCode).toBe(0);
  });

  test("none passes a project with error-severity findings", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("with-error"),
      "--json",
      "--fail-on",
      "none",
    ]);

    expect(exitCode).toBe(0);
    expect(
      parseReport(stdout).diagnostics.some((d) => d.severity === "error")
    ).toBe(true);
  });

  test("none still exits 2 when a file could not be analyzed", async () => {
    const { exitCode } = await runCli([
      fixture("partly-broken"),
      "--json",
      "--fail-on",
      "none",
    ]);

    expect(exitCode).toBe(2);
  });

  test("rejects an unknown severity", async () => {
    const { exitCode, stderr } = await runCli([
      fixture("clean"),
      "--json",
      "--fail-on",
      "critical",
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Allowed choices are error, warning, info, none");
  });
});

// Warnings: no-root-user and avoid-dev-dependencies. Infos:
// require-healthcheck and require-labels.
const BASELINE_DOCKERFILE = [
  "FROM node:22.2.0-alpine",
  "WORKDIR /app",
  "COPY package.json ./",
  "RUN npm ci",
  "COPY . .",
  'CMD ["node", "index.js"]',
].join("\n");

// A project whose Dockerfile can be rewritten between scans, and a saved
// report kept outside it.
const withBaselineProject = async (
  run: (paths: {
    baseline: string;
    project: string;
    write: (dockerfile: string) => void;
  }) => Promise<void>
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-baseline-"));
  const project = path.join(root, "project");
  const baseline = path.join(root, "baseline.json");

  const write = (dockerfile: string) => {
    fs.writeFileSync(path.join(project, "Dockerfile"), dockerfile);
  };

  try {
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, ".dockerignore"), "node_modules\n");
    write(BASELINE_DOCKERFILE);
    const saved = await runCli([project, "--json"]);
    fs.writeFileSync(baseline, saved.stdout);
    await run({ baseline, project, write });
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

describe("--baseline", () => {
  test("passes a project whose findings are all in the saved report", async () => {
    await withBaselineProject(async ({ baseline, project }) => {
      const without = await runCli([project, "--json", "--fail-on", "info"]);

      const withBaseline = await runCli([
        project,
        "--json",
        "--fail-on",
        "info",
        "--baseline",
        baseline,
      ]);

      const report = parseReport(withBaseline.stdout);

      expect(without.exitCode).toBe(1);
      expect(withBaseline.exitCode).toBe(0);
      expect(withBaseline.stderr).not.toContain("no finding matches");
      expect(report.baseline).toEqual({
        existing: report.diagnostics.length,
        new: 0,
        resolved: 0,
      });
      expect(report.diagnostics.every((d) => d.new === false)).toBe(true);
    });
  });

  test("fails on a new finding and marks only that one new", async () => {
    await withBaselineProject(async ({ baseline, project, write }) => {
      write(BASELINE_DOCKERFILE.replace("COPY . .", "COPY . .\nWORKDIR app"));

      const { exitCode, stdout } = await runCli([
        project,
        "--json",
        "--fail-on",
        "warning",
        "--baseline",
        baseline,
      ]);

      const report = parseReport(stdout);

      expect(exitCode).toBe(1);
      expect(report.baseline?.new).toBe(1);
      expect(
        report.diagnostics.flatMap((d) => (d.new === true ? [d.rule] : []))
      ).toEqual(["docker-doctor/absolute-workdir"]);
    });
  });

  test("--fail-on decides whether a new finding fails", async () => {
    await withBaselineProject(async ({ baseline, project, write }) => {
      write(BASELINE_DOCKERFILE.replace("COPY . .", "COPY . .\nWORKDIR app"));

      const exitCodeFor = async (failOn: string): Promise<number> => {
        const { exitCode } = await runCli([
          project,
          "--score",
          "--fail-on",
          failOn,
          "--baseline",
          baseline,
        ]);

        return exitCode;
      };

      expect(await exitCodeFor("error")).toBe(0);
      expect(await exitCodeFor("warning")).toBe(1);
      expect(await exitCodeFor("none")).toBe(0);
    });
  });

  test("counts a fixed finding as resolved", async () => {
    await withBaselineProject(async ({ baseline, project, write }) => {
      write(BASELINE_DOCKERFILE.replace("CMD", "USER node\nCMD"));

      const { exitCode, stdout } = await runCli([
        project,
        "--json",
        "--fail-on",
        "info",
        "--baseline",
        baseline,
      ]);

      expect(exitCode).toBe(0);
      expect(parseReport(stdout).baseline).toMatchObject({
        new: 0,
        resolved: 1,
      });
    });
  });

  test("keeps findings existing when lines are inserted above them", async () => {
    await withBaselineProject(async ({ baseline, project, write }) => {
      write(
        `# syntax=docker/dockerfile:1\n# build the app\n\n${BASELINE_DOCKERFILE.replace("COPY . .", "\n\nCOPY . .")}`
      );

      const { exitCode, stdout } = await runCli([
        project,
        "--json",
        "--fail-on",
        "info",
        "--baseline",
        baseline,
      ]);

      expect(exitCode).toBe(0);
      expect(parseReport(stdout).baseline).toMatchObject({
        new: 0,
        resolved: 0,
      });
    });
  });

  test("leaves the score and the findings as they are without it", async () => {
    await withBaselineProject(async ({ baseline, project, write }) => {
      write(BASELINE_DOCKERFILE.replace("COPY . .", "COPY . .\nWORKDIR app"));

      const plain = await runCli([project, "--json"]);

      const compared = await runCli([
        project,
        "--json",
        "--baseline",
        baseline,
      ]);

      const without = parseReport(plain.stdout);
      const withBaseline = parseReport(compared.stdout);

      const scoreOnly = await runCli([
        project,
        "--score",
        "--baseline",
        baseline,
      ]);

      expect(without.baseline).toBeNull();
      expect(without.diagnostics.some((d) => "new" in d)).toBe(false);
      expect(withBaseline.score).toBe(without.score);
      expect(scoreOnly.stdout.trim()).toBe(String(without.score));
      expect(
        withBaseline.diagnostics.map(({ new: _new, ...rest }) => rest)
      ).toEqual(without.diagnostics);
    });
  });

  test("--json, --score and the terminal report agree on the exit code", async () => {
    await withBaselineProject(async ({ baseline, project, write }) => {
      write(BASELINE_DOCKERFILE.replace("COPY . .", "COPY . .\nWORKDIR app"));

      const flags = ["--fail-on", "warning", "--baseline", baseline];
      const json = await runCli([project, "--json", ...flags]);
      const score = await runCli([project, "--score", ...flags]);
      const terminal = await runCli([project, ...flags]);

      expect([json.exitCode, score.exitCode, terminal.exitCode]).toEqual([
        1, 1, 1,
      ]);
      expect(terminal.stdout).toContain("Baseline: 1 new, ");
    });
  });

  test("warns when a report saved from another directory matches nothing", async () => {
    await withBaselineProject(async ({ baseline, project }) => {
      const parent = await runCli([path.dirname(project), "--json"]);
      fs.writeFileSync(baseline, parent.stdout);

      const { stderr, stdout } = await runCli([
        project,
        "--json",
        "--baseline",
        baseline,
      ]);

      expect(parseReport(stdout).baseline?.existing).toBe(0);
      expect(stderr).toContain(
        "Warning: no finding matches the --baseline report."
      );
    });
  });

  test("does not warn when every saved finding of a Compose file was fixed", async () => {
    await withBaselineProject(async ({ baseline, project }) => {
      const composeFile = path.join(project, "compose.yaml");
      fs.rmSync(path.join(project, "Dockerfile"));
      fs.writeFileSync(composeFile, "services:\n  web:\n    image: nginx\n");

      const saved = await runCli([project, "--json"]);
      fs.writeFileSync(baseline, saved.stdout);
      fs.writeFileSync(composeFile, "services: {}\n");

      const { stderr, stdout } = await runCli([
        project,
        "--json",
        "--baseline",
        baseline,
      ]);

      expect(parseReport(stdout).baseline?.resolved).toBeGreaterThan(0);
      expect(stderr).not.toContain("no finding matches");
    });
  });

  test("does not warn when the only saved finding was fixed and another appeared in the same file", async () => {
    await withBaselineProject(async ({ baseline, project, write }) => {
      write(BASELINE_DOCKERFILE.replace("COPY . .", "RUN cd /app && make"));
      const scan = await runCli([project, "--json"]);
      const saved = parseReport(scan.stdout);

      fs.writeFileSync(
        baseline,
        JSON.stringify({
          ...saved,
          diagnostics: saved.diagnostics.filter(
            (d) => d.rule === "docker-doctor/avoid-run-cd"
          ),
        })
      );

      const fixed = BASELINE_DOCKERFILE.replace(
        "COPY . .",
        "WORKDIR /app\nRUN make"
      );

      write(`${fixed}\nWORKDIR app`);

      const { stderr, stdout } = await runCli([
        project,
        "--json",
        "--baseline",
        baseline,
      ]);

      const report = parseReport(stdout);

      expect(report.baseline?.existing).toBe(0);
      expect(report.baseline?.resolved).toBe(1);
      expect(report.baseline?.new).toBeGreaterThan(0);
      expect(stderr).not.toContain("--baseline");
    });
  });

  test("warns when a root report is used for a scan of a subdirectory", async () => {
    await withBaselineProject(async ({ baseline, project }) => {
      const services = path.join(project, "svc");

      fs.mkdirSync(path.join(services, "a"), { recursive: true });
      fs.renameSync(
        path.join(project, "Dockerfile"),
        path.join(services, "a", "Dockerfile")
      );
      const root = await runCli([project, "--json"]);
      fs.writeFileSync(baseline, root.stdout);

      const { stderr } = await runCli([
        services,
        "--json",
        "--baseline",
        baseline,
      ]);

      expect(stderr).toContain(
        "Warning: no finding matches the --baseline report."
      );
    });
  });

  test("never warns when the saved report has no findings", async () => {
    await withBaselineProject(async ({ baseline, project }) => {
      const saved = parseReport(fs.readFileSync(baseline, "utf-8"));
      fs.writeFileSync(baseline, JSON.stringify({ ...saved, diagnostics: [] }));

      const { stderr, stdout } = await runCli([
        project,
        "--json",
        "--baseline",
        baseline,
      ]);

      const report = parseReport(stdout);

      expect(report.baseline?.existing).toBe(0);
      expect(report.baseline?.new).toBe(report.diagnostics.length);
      expect(stderr).not.toContain("--baseline");
    });
  });

  test("fails on a new finding beside a value that is written twice", async () => {
    await withBaselineProject(async ({ baseline, project }) => {
      const scan = async (settings: string, ...flags: string[]) => {
        fs.writeFileSync(
          path.join(project, "compose.yaml"),
          `services:\n  web: { image: "nginx:1.27", ${settings} }\n`
        );

        return await runCli([project, "--json", ...flags]);
      };

      const twice = "cap_add: [ALL, ALL]";
      const saved = await scan(twice);
      const report = parseReport(saved.stdout);

      const found = report.diagnostics.filter(
        ({ rule }) => rule === "docker-doctor/no-privileged-service"
      );

      // Version 0.13.0 writes a finding for each of the two, with these keys.
      const older = ["6c1b6f5b997be8fa", "8cecd7213f1478bb"].flatMap(
        (fingerprint) => found.map((finding) => ({ ...finding, fingerprint }))
      );

      fs.writeFileSync(
        baseline,
        JSON.stringify({
          ...report,
          diagnostics: [...report.diagnostics, ...older],
        })
      );

      const same = await scan(twice, "--baseline", baseline);

      const more = await scan(
        `${twice}, privileged: true`,
        "--baseline",
        baseline
      );

      expect(found.map(({ line }) => line)).toEqual([2]);
      expect(same.exitCode).toBe(0);
      expect(parseReport(same.stdout).baseline?.new).toBe(0);
      expect(more.exitCode).toBe(1);
      expect(parseReport(more.stdout).baseline?.new).toBe(1);
    });
  });

  test("still exits 2 when a file could not be analyzed", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-baseline-broken-"));
    const baseline = path.join(root, "baseline.json");

    try {
      const saved = await runCli([fixture("partly-broken"), "--json"]);
      fs.writeFileSync(baseline, saved.stdout);

      const { exitCode } = await runCli([
        fixture("partly-broken"),
        "--json",
        "--baseline",
        baseline,
      ]);

      expect(saved.exitCode).toBe(2);
      expect(exitCode).toBe(2);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("refuses a report without fingerprints, a non-report and a missing file", async () => {
    await withBaselineProject(async ({ baseline, project }) => {
      const saved = parseReport(fs.readFileSync(baseline, "utf-8"));
      const schema7 = path.join(path.dirname(baseline), "schema7.json");
      const notJson = path.join(path.dirname(baseline), "not-json.json");

      fs.writeFileSync(
        schema7,
        JSON.stringify({
          ...saved,
          diagnostics: saved.diagnostics.map(
            ({ fingerprint: _fingerprint, ...rest }) => rest
          ),
          schemaVersion: 7,
        })
      );
      fs.writeFileSync(notJson, "{ not json");

      const old = await runCli([project, "--json", "--baseline", schema7]);
      const broken = await runCli([project, "--json", "--baseline", notJson]);

      const missing = await runCli([
        project,
        "--json",
        "--baseline",
        path.join(path.dirname(baseline), "missing.json"),
      ]);

      expect(old.exitCode).toBe(1);
      expect(old.stderr).toContain("have no fingerprints");
      expect(old.stderr).toContain(`--json --fail-on none > '${schema7}'`);
      expect(old.stdout).toBe("");
      expect(broken.exitCode).toBe(1);
      expect(broken.stderr).toContain("is not a docker-doctor JSON report");
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain("Cannot read the --baseline report");
    });
  });

  test.each([
    ["of an old schema whose findings have a fingerprint", 7, 0],
    ["with one finding that lost its fingerprint", 8, 1],
  ])("refuses a report %s", async (_name, schemaVersion, lost) => {
    await withBaselineProject(async ({ baseline, project }) => {
      const saved = parseReport(fs.readFileSync(baseline, "utf-8"));

      const diagnostics = saved.diagnostics.map(
        ({ fingerprint, ...finding }, index) =>
          index < lost ? finding : { ...finding, fingerprint }
      );

      fs.writeFileSync(
        baseline,
        JSON.stringify({ ...saved, diagnostics, schemaVersion })
      );

      const { exitCode, stderr } = await runCli([
        project,
        "--json",
        "--baseline",
        baseline,
      ]);

      expect(diagnostics.length).toBeGreaterThan(1);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("have no fingerprints");
    });
  });
});

describe("rules subcommands", () => {
  test("rules explain accepts the short rule name", async () => {
    const { exitCode, stdout } = await runCli([
      "rules",
      "explain",
      "no-root-user",
    ]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("docker-doctor/no-root-user");
    expect(stdout).toContain("Help / Fix");
  });

  test("rules explain accepts the full rule key", async () => {
    const { exitCode, stdout } = await runCli([
      "rules",
      "explain",
      "docker-doctor/no-root-user",
    ]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Help / Fix");
  });

  test.each([
    [["rules", "list", "--json"], "--json"],
    [["rules", "explain", "no-root-user", "--score"], "--score"],
    [["install", "--json"], "--json"],
    [["install", "--version"], "--version"],
  ])("%j rejects a scan flag instead of ignoring it", async (args, flag) => {
    const { exitCode, stderr, stdout } = await runCli(args);

    expect(exitCode).toBe(1);
    expect(stderr).toContain(`unknown option '${flag}'`);
    expect(stderr).toContain("(add --help for additional information)");
    expect(stdout).toBe("");
  });

  test("a scan flag still works on either side of the directory", async () => {
    const before = await runCli(["--json", fixture("clean")]);
    const after = await runCli([fixture("clean"), "--json"]);

    expect(before.exitCode).toBe(0);
    expect(after.exitCode).toBe(0);
    expect(parseReport(before.stdout).diagnostics).toEqual(
      parseReport(after.stdout).diagnostics
    );
  });

  test("rules list prints every rule", async () => {
    const { exitCode, stdout } = await runCli(["rules", "list"]);
    expect(exitCode).toBe(0);

    for (const rule of allRules) {
      expect(stdout).toContain(`- ${rule.key}`);
    }
  });
});

describe("unanalyzable files", () => {
  test("a Compose file that cannot be parsed exits 2, not 0", async () => {
    const { exitCode } = await runCli([
      fixture("unparseable-compose"),
      "--json",
    ]);

    expect(exitCode).toBe(2);
  });

  test("the failure is reported on stderr and stdout stays valid JSON", async () => {
    const { stderr, stdout } = await runCli([
      fixture("unparseable-compose"),
      "--json",
    ]);

    expect(stderr).toContain("could not analyze");
    expect(() => parseReport(stdout)).not.toThrow();
  });

  test("--score prints nothing when no file was analyzed, and exits 2", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("unparseable-compose"),
      "--score",
    ]);

    expect(exitCode).toBe(2);
    expect(stdout).toBe("");
  });

  test("--score still prints only an integer when some files were analyzed", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("partly-broken"),
      "--score",
    ]);

    expect(exitCode).toBe(2);
    expect(stdout).toMatch(/^\d+\n$/u);
  });

  test("an unterminated heredoc makes the scan incomplete (exit 2) instead of silently clean", async () => {
    const { exitCode, stderr, stdout } = await runCli([
      fixture("unterminated-heredoc"),
      "--json",
    ]);

    expect(exitCode).toBe(2);
    expect(stderr).toContain("Unterminated heredoc");
    expect(() => parseReport(stdout)).not.toThrow();
  });

  test("the JSON report lists the file that could not be analyzed", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("unterminated-heredoc"),
      "--json",
    ]);

    expect(exitCode).toBe(2);
    const report = parseReport(stdout);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0].file).toBe("Dockerfile");
    expect(report.failures[0].message).toContain("Unterminated heredoc");
  });
});

describe("Compose merge tags", () => {
  test("a file that uses !reset and !override scans without writing to stderr", async () => {
    const { exitCode, stderr, stdout } = await runCli([
      fixture("compose-merge-tags"),
      "--json",
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);

    // web sets its limits under !override, so only worker is reported.
    const report = parseReport(stdout);
    expect(report.failures).toEqual([]);
    expect(report.diagnostics.map((d) => d.rule)).toEqual([
      "docker-doctor/require-resource-limits",
    ]);
  });
});

describe("Compose override files", () => {
  test("judges the service Compose runs from the base and its override", async () => {
    const { exitCode, stderr, stdout } = await runCli([
      fixture("compose-override"),
      "--json",
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);

    // web takes its limits and restart policy from compose.yaml. Only
    // adminer, which compose.override.yaml alone defines, lacks them.
    const report = parseReport(stdout);
    expect(
      report.diagnostics.map((d) => `${d.file}:${d.line}:${d.rule}`)
    ).toEqual([
      "compose.override.yaml:5:docker-doctor/require-resource-limits",
      "compose.override.yaml:5:docker-doctor/require-restart-policy",
    ]);
  });

  test("reports a setting the override resets on the override, at the reset", async () => {
    const { stdout } = await runCli([
      fixture("compose-override-reset"),
      "--json",
    ]);

    // compose.yaml already sets the restart policy, so only the override
    // can give it back.
    const report = parseReport(stdout);
    expect(
      report.diagnostics.map((d) => `${d.file}:${d.line}:${d.rule}`)
    ).toEqual(["compose.override.yaml:3:docker-doctor/require-restart-policy"]);
  });

  test("reports an undefined model in the override, at the reference", async () => {
    const { stdout } = await runCli([
      fixture("compose-override-model"),
      "--json",
    ]);

    const report = parseReport(stdout);
    expect(
      report.diagnostics
        .filter((d) => d.rule === "docker-doctor/undefined-model-reference")
        .map((d) => `${d.file}:${d.line}`)
    ).toEqual(["compose.override.yaml:4"]);
  });

  test("warns on stderr when a directory holds several override names", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-overrides-"));

    try {
      const service = "services:\n  web:\n    image: nginx:1.27\n";

      for (const name of [
        "compose.yaml",
        "compose.override.yaml",
        "docker-compose.override.yml",
      ]) {
        fs.writeFileSync(path.join(root, name), service);
      }

      const { stderr, stdout } = await runCli([root, "--json"]);

      expect(stderr).toContain("Warning: Found several Compose override files");
      expect(stderr).toContain("Compose uses compose.override.yaml");
      expect(parseReport(stdout).failures).toEqual([]);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("unreadable directories", () => {
  // chmod 000 does not stop root, and Windows has no POSIX modes.
  const canTestPermissions =
    process.platform !== "win32" && process.getuid?.() !== 0;

  test.skipIf(!canTestPermissions)(
    "an unreadable subdirectory is skipped with a warning and the scan completes",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-unreadable-"));
      const locked = path.join(root, "locked");

      try {
        for (const dir of ["ok", "locked"]) {
          fs.mkdirSync(path.join(root, dir));
          fs.writeFileSync(
            path.join(root, dir, "Dockerfile"),
            'FROM node:22-alpine\nUSER node\nCMD ["node"]\n'
          );
        }

        fs.chmodSync(locked, 0o000);

        const { exitCode, stderr, stdout } = await runCli([root, "--json"]);

        expect(exitCode).toBe(0);
        expect(stderr).toContain("skipped unreadable directory locked");
        expect(parseReport(stdout).project.dockerfiles).toEqual([
          "ok/Dockerfile",
        ]);
      } finally {
        fs.chmodSync(locked, 0o700);
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );
});

const scanLinkedFile = async (name: string, target: string) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-device-"));

  try {
    fs.symlinkSync(target, path.join(root, name));

    const { exitCode, stderr, stdout } = await runCli([root, "--json"]);

    return { exitCode, report: parseReport(stdout), stderr };
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

describe("files that are not regular files", () => {
  // Windows has no /dev/zero.
  const canTestDevices = process.platform !== "win32";

  test.skipIf(!canTestDevices)(
    "a Dockerfile that links to /dev/zero fails the scan instead of reading it",
    async () => {
      const { exitCode, report, stderr } = await scanLinkedFile(
        "Dockerfile",
        "/dev/zero"
      );

      expect(exitCode).toBe(2);
      expect(stderr).toContain(
        "Failed to analyze Dockerfile Dockerfile: not a regular file"
      );
      expect(report.failures).toEqual([
        { file: "Dockerfile", message: "not a regular file" },
      ]);
    }
  );

  test.skipIf(!canTestDevices)(
    "a Compose file that links to /dev/zero fails the scan instead of reading it",
    async () => {
      const { exitCode, report, stderr } = await scanLinkedFile(
        "compose.yaml",
        "/dev/zero"
      );

      expect(exitCode).toBe(2);
      expect(stderr).toContain(
        "Failed to analyze Compose file compose.yaml: not a regular file"
      );
      expect(report.failures).toEqual([
        { file: "compose.yaml", message: "not a regular file" },
      ]);
    }
  );

  test.skipIf(!canTestDevices)(
    "a Dockerfile that links to a regular file is still scanned",
    async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-link-"));

      try {
        fs.writeFileSync(
          path.join(root, "real"),
          'FROM node:22-alpine\nUSER node\nCMD ["node"]\n'
        );
        fs.symlinkSync("real", path.join(root, "Dockerfile"));

        const { exitCode, stdout } = await runCli([root, "--json"]);
        const report = parseReport(stdout);

        expect(exitCode).toBe(0);
        expect(report.analyzedFiles).toBe(1);
        expect(report.failures).toEqual([]);
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );
});

describe("files that link outside the scanned directory", () => {
  const OUTSIDE_LINE = "FROM outside-secret:latest";

  const scanOutsideLink = async (name: string) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "dd-outside-"));
    const root = path.join(parent, "repo");

    try {
      fs.mkdirSync(root);
      fs.mkdirSync(path.join(parent, "outside"));
      fs.writeFileSync(
        path.join(parent, "outside", "target"),
        `${OUTSIDE_LINE}\nUSER root\n`
      );
      fs.symlinkSync(
        path.join("..", "outside", "target"),
        path.join(root, name)
      );

      const { exitCode, stderr, stdout } = await runCli([root, "--json"]);

      return { exitCode, report: parseReport(stdout), stderr, stdout };
    } finally {
      fs.rmSync(parent, { force: true, recursive: true });
    }
  };

  test("a Dockerfile that links outside the root is not read", async () => {
    const { exitCode, report, stderr, stdout } =
      await scanOutsideLink("Dockerfile");

    expect(exitCode).toBe(2);
    expect(stderr).toContain(
      "Failed to analyze Dockerfile Dockerfile: links outside the scanned directory"
    );
    expect(report.failures).toEqual([
      { file: "Dockerfile", message: "links outside the scanned directory" },
    ]);
    expect(report.analyzedFiles).toBe(0);
    expect(stdout).not.toContain("outside-secret");
  });

  test("a Compose file that links outside the root is not read", async () => {
    const { exitCode, report, stderr } = await scanOutsideLink("compose.yaml");

    expect(exitCode).toBe(2);
    expect(stderr).toContain(
      "Failed to analyze Compose file compose.yaml: links outside the scanned directory"
    );
    expect(report.failures).toEqual([
      { file: "compose.yaml", message: "links outside the scanned directory" },
    ]);
  });

  test("a Dockerfile that links into a subdirectory of the root is still scanned", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-inside-"));

    try {
      fs.mkdirSync(path.join(root, "docker"));
      fs.writeFileSync(
        path.join(root, "docker", "app"),
        'FROM node:22-alpine\nUSER node\nCMD ["node"]\n'
      );
      fs.symlinkSync(path.join("docker", "app"), path.join(root, "Dockerfile"));

      const { exitCode, stdout } = await runCli([root, "--json"]);
      const report = parseReport(stdout);

      expect(exitCode).toBe(0);
      expect(report.analyzedFiles).toBe(1);
      expect(report.failures).toEqual([]);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
});

const noDotEnv = () => {
  // The run without a `.env` file is the expected output.
};

const findingsOf = (stdout: string) =>
  parseReport(stdout).diagnostics.map(({ line, message, rule }) => ({
    line,
    message,
    rule,
  }));

describe("the .env file beside a Compose file", () => {
  const SECRET = "not-a-real-value";

  const COMPOSE = [
    "services:",
    "  db:",
    `    image: postgres:\${PG_TAG:-latest}`,
    "    restart: unless-stopped",
    "    mem_limit: 256m",
    "    environment:",
    `      DB_PASSWORD: "\${DB_PASSWORD}"`,
    "",
  ].join("\n");

  const scanWithDotEnv = async (
    writeDotEnv: (root: string, dotEnv: string) => void,
    args: string[] = ["--json"],
    compose = COMPOSE
  ) => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "dd-dotenv-"));
    const root = path.join(parent, "repo");

    try {
      fs.mkdirSync(root);
      fs.writeFileSync(path.join(root, "compose.yaml"), compose);
      writeDotEnv(root, path.join(root, ".env"));

      return await runCli([root, ...args]);
    } finally {
      fs.rmSync(parent, { force: true, recursive: true });
    }
  };

  const fileWith = (_: string, dotEnv: string) => {
    fs.writeFileSync(dotEnv, `PG_TAG=17.2\nDB_PASSWORD=${SECRET}\n`);
  };

  const writeSecrets = (_: string, dotEnv: string) => {
    fs.writeFileSync(
      dotEnv,
      [
        `DB_PASSWORD=/etc/${SECRET}:/mnt:rw`,
        `CLIENT_SECRET='${SECRET}$1'`,
        `WIN_PASSWORD="C:\\\\${SECRET}\\\\data"`,
        "API_TOKEN=sec123",
        `URL=postgres://u:pass@${SECRET}.internal/db`,
        'PRIVATE_KEY="  SYS_ADMIN  "',
        "",
      ].join("\n")
    );
  };

  test("is read for interpolation, and its values stay out of the output", async () => {
    const json = await scanWithDotEnv(fileWith);
    const text = await scanWithDotEnv(fileWith, ["--verbose"]);

    expect(json.exitCode).toBe(0);
    expect(parseReport(json.stdout).diagnostics).toEqual([]);

    for (const { stderr, stdout } of [json, text]) {
      expect(stdout).not.toContain(SECRET);
      expect(stderr).not.toContain(SECRET);
    }
  });

  test("never shows a secret-looking value, whatever a rule does with it", async () => {
    const compose = [
      "services:",
      "  app:",
      `    image: registry.example/app\${API_TOKEN}svc:latest`,
      "    restart: unless-stopped",
      "    mem_limit: 256m",
      `    cap_add: ["\${PRIVATE_KEY}"]`,
      `    models: ["\${URL}"]`,
      "    volumes:",
      `      - "\${DB_PASSWORD}"`,
      `      - "/etc/\${CLIENT_SECRET}:/mnt"`,
      `      - "\${WIN_PASSWORD}:/data"`,
      "",
    ].join("\n");

    const runs = await Promise.all(
      [["--json"], ["--verbose"]].map(
        async (args) => await scanWithDotEnv(writeSecrets, args, compose)
      )
    );

    for (const { stderr, stdout } of runs) {
      for (const output of [stdout, stderr]) {
        expect(output).not.toContain(SECRET);
        expect(output).not.toContain("sec123");
        expect(output).not.toContain("SYS_ADMIN");
      }
    }
  });

  test("is still read under --no-config", async () => {
    const { stdout } = await scanWithDotEnv(fileWith, [
      "--json",
      "--no-config",
    ]);

    expect(parseReport(stdout).diagnostics).toEqual([]);
  });

  test.each([
    [
      "links outside the scanned directory",
      (root: string, dotEnv: string) => {
        fileWith(root, path.join(root, "..", "outside.env"));
        fs.symlinkSync(path.join("..", "outside.env"), dotEnv);
      },
    ],
    [
      "a link to a file that does not exist",
      (_: string, dotEnv: string) => {
        fs.symlinkSync("missing.env", dotEnv);
      },
    ],
    [
      "not a regular file",
      (_: string, dotEnv: string) => {
        fs.mkdirSync(dotEnv);
      },
    ],
    [
      "line 2: unterminated quoted value",
      (_: string, dotEnv: string) => {
        fs.writeFileSync(dotEnv, `PG_TAG=17.2\nDB_PASSWORD='${SECRET}\n`);
      },
    ],
  ])("is skipped with a warning when it is %s", async (reason, write) => {
    const { exitCode, stderr, stdout } = await scanWithDotEnv(write);
    const report = parseReport(stdout);

    expect(stderr).toContain(
      `Warning: Skipped .env for interpolation: ${reason}`
    );
    expect(stderr).not.toContain(SECRET);
    expect(stderr).not.toContain("dd-dotenv-");
    expect(stdout).not.toContain(SECRET);
    expect(exitCode).toBe(0);
    expect(report.failures).toEqual([]);
    expect(report.diagnostics.map(({ rule }) => rule)).toEqual([
      "docker-doctor/pin-service-image",
    ]);
  });

  test.each([
    ["DB_PASSWORD", "'$not-a-real-value'"],
    ["DB_PASSWORD", "$$not-a-real-value"],
    ["DB_PASSWORD", String.raw`"\$not-a-real-value"`],
    ["DB_PASSWORD", "'$2b$10$not-a-real-bcrypt'"],
    ["DB_PASSWORD", `'"$not-a-real-value"'`],
    [
      "API_TOKEN",
      "https://not-a-real-secret-url.example/hook/not-a-real-token",
    ],
    [
      "API_TOKEN",
      "https://not-a-real-host.example/secret-path?token=not-a-real-value",
    ],
  ])(
    "never substitutes a variable with a secret name: %s=%s",
    async (name, written) => {
      const compose = [
        "services:",
        "  app:",
        "    image: nginx:1.27",
        "    restart: unless-stopped",
        "    mem_limit: 256m",
        `    volumes: ["/etc/\${${name}}:/mnt"]`,
        `    models: ["\${${name}}"]`,
        "",
      ].join("\n");

      const writeRow = (_: string, dotEnv: string) => {
        fs.writeFileSync(dotEnv, `${name}=${written}\n`);
      };

      const [json, verbose, expected] = await Promise.all([
        scanWithDotEnv(writeRow, ["--json"], compose),
        scanWithDotEnv(writeRow, ["--verbose"], compose),
        scanWithDotEnv(noDotEnv, ["--json"], compose),
      ]);

      for (const { stderr, stdout } of [json, verbose]) {
        expect(stdout).not.toContain("not-a-real");
        expect(stderr).not.toContain("not-a-real");
      }

      expect(findingsOf(json.stdout)).toEqual(findingsOf(expected.stdout));
    }
  );

  test.each([100, 1000])(
    "does not substitute a value of a million characters used %i times",
    async (uses) => {
      const compose = [
        "services:",
        "  app:",
        "    image: nginx:1.27",
        "    restart: unless-stopped",
        "    mem_limit: 256m",
        `    volumes: ["/etc/${"$BIG".repeat(uses)}:/mnt"]`,
        "",
      ].join("\n");

      const [big, expected] = await Promise.all([
        scanWithDotEnv(
          (_, dotEnv) => {
            fs.writeFileSync(dotEnv, `BIG=${"a".repeat(1_000_000)}\n`);
          },
          ["--json"],
          compose
        ),
        scanWithDotEnv(noDotEnv, ["--json"], compose),
      ]);

      expect(big.exitCode).toBe(0);
      expect(findingsOf(big.stdout)).toEqual(findingsOf(expected.stdout));
    }
  );

  test("reads a value after 200,000 comment lines", async () => {
    const { exitCode, stderr, stdout } = await scanWithDotEnv((_, dotEnv) => {
      fs.writeFileSync(
        dotEnv,
        `${"# a comment\n".repeat(200_000)}PG_TAG=17.2\n`
      );
    });

    expect(stderr).not.toContain("Skipped");
    expect(exitCode).toBe(0);
    expect(parseReport(stdout).diagnostics).toEqual([]);
  });
});

describe("agent-stack fixture", () => {
  test("reports the interpolated socket mount and the provider-syntax model", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("agent-stack"),
      "--json",
    ]);

    expect(exitCode).toBe(1);
    const report = parseReport(stdout);

    const findings = report.diagnostics.map(
      (d: { rule: string; line?: number }) => [d.rule, d.line]
    );

    expect(findings).toEqual([
      ["docker-doctor/no-docker-socket-mount", 11],
      ["docker-doctor/pin-model-version", 27],
    ]);
  });
});

describe("--json contract", () => {
  test("with-error fixture produces parseable JSON", async () => {
    const { stdout } = await runCli([fixture("with-error"), "--json"]);
    expect(() => parseReport(stdout)).not.toThrow();
  });

  test("report has exactly the documented top-level keys", async () => {
    const { stdout } = await runCli([fixture("with-error"), "--json"]);
    const report = parseReport(stdout);
    expect(Object.keys(report).toSorted()).toEqual(
      [
        "analyzedFiles",
        "baseline",
        "diagnostics",
        "failures",
        "label",
        "project",
        "schemaVersion",
        "score",
        "suppressed",
        "timestamp",
      ].toSorted()
    );
  });

  test("schemaVersion is 8 and analyzedFiles counts the scanned files", async () => {
    const { stdout } = await runCli([fixture("multi-file"), "--json"]);
    const report = parseReport(stdout);
    expect(report.schemaVersion).toBe(8);
    expect(report.analyzedFiles).toBe(2);
  });

  test("every finding, suppressed or not, carries a distinct fingerprint", async () => {
    const { stdout } = await runCli([fixture("ignore-compose"), "--json"]);
    const { diagnostics, suppressed } = parseReport(stdout);

    const fingerprints = [...diagnostics, ...suppressed].map(
      (d) => d.fingerprint
    );

    expect(diagnostics.length).toBeGreaterThan(0);
    expect(suppressed.length).toBeGreaterThan(0);
    expect(new Set(fingerprints).size).toBe(fingerprints.length);

    for (const fingerprint of fingerprints) {
      expect(fingerprint).toMatch(/^[0-9a-f]{16}$/u);
    }
  });

  test("a complete scan reports an empty failures list", async () => {
    const { stdout } = await runCli([fixture("clean"), "--json"]);
    const report = parseReport(stdout);
    expect(report.failures).toEqual([]);
  });

  test("score is a number in [0, 100]", async () => {
    const { stdout } = await runCli([fixture("with-error"), "--json"]);
    const report = parseReport(stdout);
    expect(report.score).toBeTypeOf("number");
    expect(report.score).toBeGreaterThanOrEqual(0);
    expect(report.score).toBeLessThanOrEqual(100);
  });

  test("every diagnostic has the required shape", async () => {
    const { stdout } = await runCli([fixture("with-error"), "--json"]);
    const report = parseReport(stdout);
    expect(Array.isArray(report.diagnostics)).toBe(true);

    for (const d of report.diagnostics) {
      expect(d.file).toBeTypeOf("string");
      expect(d.help).toBeTypeOf("string");
      expect(d.message).toBeTypeOf("string");
      expect(d.rule).toBeTypeOf("string");
      expect(["error", "warning", "info"]).toContain(d.severity);
      expect([
        "Security",
        "Performance",
        "Best Practices",
        "Compose",
        "Image Size",
      ]).toContain(d.category);
    }
  });

  test("at least one diagnostic has severity error", async () => {
    const { stdout } = await runCli([fixture("with-error"), "--json"]);
    const report = parseReport(stdout);
    expect(
      report.diagnostics.some(
        (d: { severity: string }) => d.severity === "error"
      )
    ).toBe(true);
  });
});

describe("--score contract", () => {
  test("clean fixture prints only an integer score", async () => {
    const { stdout } = await runCli([fixture("clean"), "--score"]);
    const trimmed = stdout.trim();
    expect(Number.isInteger(Number(trimmed))).toBe(true);
    expect(trimmed.split("\n")).toHaveLength(1);
  });

  test("clean fixture score is >= 50", async () => {
    const { stdout } = await runCli([fixture("clean"), "--score"]);
    expect(Number(stdout.trim())).toBeGreaterThanOrEqual(50);
  });

  test("--score exits 1 when an error-severity diagnostic is present", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("with-error"),
      "--score",
    ]);

    expect(exitCode).toBe(1);
    expect(Number.isInteger(Number(stdout.trim()))).toBe(true);
  });

  test("--score exits 0 for a low score with no error-severity diagnostics", async () => {
    // The same project must pass or fail identically in every output mode;
    // score alone never drives the exit code.
    const { exitCode, stdout } = await runCli([
      fixture("low-score-no-errors"),
      "--score",
    ]);

    expect(Number(stdout.trim())).toBeLessThan(50);
    expect(exitCode).toBe(0);
  });
});

describe("analyzed files", () => {
  // The Dockerfile has 3 warnings and 2 infos. compose.yaml has 2 warnings.
  // The penalty of 22 averaged over 2 files is 11, which scores 85.
  const MULTI_FILE_SCORE = "85";

  test("a multi-file project scores the average over its files", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("multi-file"),
      "--score",
    ]);

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe(MULTI_FILE_SCORE);
  });

  test("files with nothing to check do not raise the score", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-stubs-"));

    try {
      fs.cpSync(fixture("multi-file"), root, { recursive: true });

      const stubs = {
        "Dockerfile.empty": "",
        "Dockerfile.notes": "# notes only\n",
        "compose.braces.yaml": "{}\n",
        "compose.empty.yaml": "",
        "compose.list.yaml": "- web\n",
      };

      for (const [name, content] of Object.entries(stubs)) {
        fs.writeFileSync(path.join(root, name), content);
      }

      const { exitCode, stdout } = await runCli([root, "--score"]);
      expect(exitCode).toBe(0);
      expect(stdout.trim()).toBe(MULTI_FILE_SCORE);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("no analyzed file gives a null score in --json and no --score output", async () => {
    const json = await runCli([fixture("all-broken"), "--json"]);
    expect(json.exitCode).toBe(2);
    const report = parseReport(json.stdout);
    expect(report.score).toBeNull();
    expect(report.label).toBeNull();
    expect(report.analyzedFiles).toBe(0);
    expect(report.failures).toHaveLength(2);

    const score = await runCli([fixture("all-broken"), "--score"]);
    expect(score.exitCode).toBe(2);
    expect(score.stdout).toBe("");
    expect(score.stderr).toContain("checked none of the 2 discovered files");
  });

  test("files with nothing to check give no score and exit 0", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-stub-only-"));

    try {
      fs.writeFileSync(path.join(root, "Dockerfile"), "# TODO\n");
      fs.writeFileSync(path.join(root, "compose.yaml"), "{}\n");

      const { exitCode, stderr, stdout } = await runCli([root, "--json"]);
      expect(exitCode).toBe(0);
      const report = parseReport(stdout);
      expect(report.score).toBeNull();
      expect(report.failures).toEqual([]);
      expect(stderr).toContain("checked none of the 2 discovered files");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("failures are listed in discovery order", async () => {
    // The files are read in parallel. Larger files finish reading later, so
    // with the largest file first a scan that kept completion order would
    // list the failures out of order.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-order-"));
    const fileCount = 12;
    const paddingLine = `# ${"x".repeat(78)}\n`;
    const broken = 'services:\n  web:\n    ports: [ "80:80"\n';

    try {
      const expected: string[] = [];

      for (let index = 1; index <= fileCount; index += 1) {
        const dir = `s${String(index).padStart(2, "0")}`;
        fs.mkdirSync(path.join(root, dir));
        fs.writeFileSync(
          path.join(root, dir, "compose.yaml"),
          paddingLine.repeat((fileCount + 1 - index) * 200) + broken
        );
        expected.push(`${dir}/compose.yaml`);
      }

      const { exitCode, stdout } = await runCli([root, "--json"]);
      expect(exitCode).toBe(2);
      const report = parseReport(stdout);
      expect(report.project.composeFiles).toEqual(expected);
      expect(report.failures.map((f: { file: string }) => f.file)).toEqual(
        expected
      );
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("empty project", () => {
  test("scanning an empty directory with --json exits 0 with no diagnostics", async () => {
    const { exitCode, stdout } = await runCli([fixture("empty"), "--json"]);
    expect(exitCode).toBe(0);
    const report = parseReport(stdout);
    expect(report.diagnostics).toEqual([]);
  });

  test("--json and --score warn on stderr and report no score", async () => {
    const json = await runCli([fixture("empty"), "--json"]);
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toContain("No Dockerfiles or Compose files found");
    const report = parseReport(json.stdout);
    expect(report.score).toBeNull();
    expect(report.label).toBeNull();
    expect(report.analyzedFiles).toBe(0);

    const score = await runCli([fixture("empty"), "--score"]);
    expect(score.exitCode).toBe(0);
    expect(score.stderr).toContain("No Dockerfiles or Compose files found");
    expect(score.stdout).toBe("");
  });

  test("a project with files gets no such warning", async () => {
    const { stderr } = await runCli([fixture("clean"), "--json"]);
    expect(stderr).not.toContain("No Dockerfiles or Compose files found");
  });

  test("a sibling <name>.dockerignore is never scanned as a Dockerfile", async () => {
    const { stdout } = await runCli([
      fixture("dockerignore-sibling"),
      "--json",
    ]);

    const report = parseReport(stdout);
    expect(report.project.dockerfiles).toEqual(["Dockerfile"]);
    expect(report.project.dockerignores).toContain("Dockerfile.dockerignore");
    expect(
      report.diagnostics.some(
        (d: { file: string }) => d.file === "Dockerfile.dockerignore"
      )
    ).toBe(false);
  });
});

describe("categories config", () => {
  test("categories: { Security: error } overrides no-root-user severity and fails the run", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("with-category-config"),
      "--json",
    ]);

    expect(exitCode).toBe(1);
    const report = parseReport(stdout);

    const rootUserDiag = report.diagnostics.find(
      (d: { rule: string }) => d.rule === "docker-doctor/no-root-user"
    );

    expect(rootUserDiag).toBeDefined();
    expect(rootUserDiag?.severity).toBe("error");
  });
});

describe("--config resolution", () => {
  const packageDir = path.join(import.meta.dir, "..");

  test("resolves relative to the current directory", async () => {
    const { exitCode, stderr } = await runCli(
      [
        fixture("clean"),
        "--json",
        "--config",
        "test/fixtures/with-category-config/docker-doctor.config.yaml",
      ],
      { cwd: packageDir }
    );

    expect(stderr).not.toContain("not found");
    expect(exitCode).toBe(0);
  });

  test("falls back to the scanned directory with a warning", async () => {
    const { exitCode, stderr } = await runCli(
      [
        fixture("with-category-config"),
        "--json",
        "--config",
        "docker-doctor.config.yaml",
      ],
      { cwd: packageDir }
    );

    expect(stderr).toContain("found relative to the scanned directory");
    // The fixture's config escalates no-root-user to error.
    expect(exitCode).toBe(1);
  });

  test("reports a missing config with the cwd-relative path", async () => {
    const { exitCode, stderr } = await runCli(
      [fixture("clean"), "--json", "--config", "does-not-exist.yaml"],
      { cwd: packageDir }
    );

    expect(exitCode).toBe(1);
    expect(stderr).toContain(
      `Specified config file not found at ${path.join(packageDir, "does-not-exist.yaml")}`
    );
  });
});

describe("--config on a directory", () => {
  test("exits 1 with a one-line error that names the path", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-configdir-"));

    try {
      fs.writeFileSync(path.join(root, "Dockerfile"), "FROM alpine:3.20\n");

      const { exitCode, stderr, stdout } = await runCli(
        [root, "--json", "--config", root],
        { cwd: root }
      );

      expect(exitCode).toBe(1);
      expect(stderr.trim().split("\n")).toHaveLength(1);
      expect(stderr).toContain(`The config path ${root} is a directory`);
      expect(stderr).not.toContain("ERR_");
      expect(stdout).toBe("");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("scan target validation", () => {
  test("a nonexistent path exits 1 with a plain error", async () => {
    const { exitCode, stderr, stdout } = await runCli([
      fixture("does-not-exist"),
      "--json",
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Directory not found");
    expect(stdout).toBe("");
  });

  test("a file path exits 1 and asks for the directory", async () => {
    const { exitCode, stderr, stdout } = await runCli([
      path.join(fixture("clean"), "Dockerfile"),
      "--json",
    ]);

    expect(exitCode).toBe(1);
    expect(stderr).toContain("is not a directory");
    expect(stdout).toBe("");
  });
});

describe("mistyped commands", () => {
  test.each([
    ["init", undefined],
    ["help", "docker-doctor --help"],
    ["list", "docker-doctor rules list"],
    ["rule", "docker-doctor rules"],
    ["instal", "docker-doctor install"],
  ])("%s exits 1 with an unknown command message", async (word, suggestion) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-command-empty-"));

    try {
      const { exitCode, stderr, stdout } = await runCli([word], { cwd: root });

      expect(exitCode).toBe(1);
      expect(stderr).toContain(`Unknown command "${word}"`);
      expect(stderr).toContain("docker-doctor --help");
      expect(stderr).not.toContain("Directory not found");
      expect(stdout).toBe("");

      if (suggestion !== undefined) {
        expect(stderr).toContain(`Did you mean "${suggestion}"?`);
      }
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test.each([
    [["scan", "."], "scan", "docker-doctor ."],
    [["check", "some/dir"], "check", "docker-doctor some/dir"],
    [["scan", ".", "--json"], "scan", "docker-doctor ."],
    [["scan", ".", "--fail-on", "warning"], "scan", "docker-doctor ."],
    [["scan", ".", "-c", "x.json"], "scan", "docker-doctor ."],
  ])(
    "%j names the command to run on the directory",
    async (args, word, suggestion) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-command-scan-"));

      try {
        const { exitCode, stderr, stdout } = await runCli(args, { cwd: root });

        expect(exitCode).toBe(1);
        expect(stderr).toContain(`Unknown command "${word}"`);
        expect(stderr).toContain(`Did you mean "${suggestion}"?`);
        expect(stderr).not.toContain("too many arguments");
        expect(stdout).toBe("");
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );

  test("quotes a directory with a space so the suggestion can be pasted", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-command-scan-"));

    try {
      const { exitCode, stderr } = await runCli(["scan", "my app"], {
        cwd: root,
      });

      expect(exitCode).toBe(1);
      expect(stderr).toContain('Did you mean docker-doctor "my app"?');
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test.each([
    [["scan", ".", "--help"], /^Usage: docker-doctor/u],
    [["scan", ".", "-h"], /^Usage: docker-doctor/u],
    [["check", "some/dir", "--version"], /^\d+\.\d+\.\d+/u],
    [["scan", ".", "-V"], /^\d+\.\d+\.\d+/u],
  ])("%j still prints what the flag asks for", async (args, expected) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-command-scan-"));

    try {
      const { exitCode, stderr, stdout } = await runCli(args, { cwd: root });

      expect(exitCode).toBe(0);
      expect(stdout).toMatch(expected);
      expect(stderr).not.toContain("Unknown command");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test.each([
    [["scan", ""]],
    [["scan", "a", "b"]],
    [["scan", ".", "--json", "b"]],
  ])("%j keeps the argument error", async (args) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-command-scan-"));

    try {
      const { exitCode, stderr } = await runCli(args, { cwd: root });

      expect(exitCode).toBe(1);
      expect(stderr).toContain("too many arguments");
      expect(stderr).not.toContain("Did you mean");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("scan alone suggests no command", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-command-scan-"));

    try {
      const { exitCode, stderr } = await runCli(["scan"], { cwd: root });

      expect(exitCode).toBe(1);
      expect(stderr).toContain('Unknown command "scan"');
      expect(stderr).not.toContain("Did you mean");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test.each([
    ["a", "b"],
    ["scan", "."],
  ])(
    "%s %s keeps the argument error when both are directories",
    async (first, second) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-command-two-"));

      try {
        fs.mkdirSync(path.join(root, first));
        fs.mkdirSync(path.join(root, second), { recursive: true });

        const { exitCode, stderr } = await runCli([first, second], {
          cwd: root,
        });

        expect(exitCode).toBe(1);
        expect(stderr).toContain("too many arguments");
        expect(stderr).not.toContain("Unknown command");
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );

  test("a real directory with a command's name is still scanned", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-command-dir-"));

    try {
      const target = path.join(root, "init");
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, "Dockerfile"), "FROM alpine:3.20\n");

      const { exitCode, stderr, stdout } = await runCli(["init", "--json"], {
        cwd: root,
      });

      expect(stderr).not.toContain("Unknown command");
      expect(exitCode).toBe(0);
      expect(parseReport(stdout).diagnostics).toBeInstanceOf(Array);
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test.each(["./init", "services", "sub/init"])(
    "the missing path %s keeps the directory error",
    async (target) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-command-path-"));

      try {
        const { exitCode, stderr } = await runCli([target], { cwd: root });

        expect(exitCode).toBe(1);
        expect(stderr).toContain("Directory not found");
        expect(stderr).not.toContain("Unknown command");
      } finally {
        fs.rmSync(root, { force: true, recursive: true });
      }
    }
  );
});

describe("ignore.files config", () => {
  test("ignored files are excluded from the scan and the report", async () => {
    // The vendored/ Dockerfile holds an error-severity finding; ignoring it
    // must remove both the diagnostics and the file from the report.
    const { exitCode, stdout } = await runCli([
      fixture("with-ignore-config"),
      "--json",
    ]);

    expect(exitCode).toBe(0);
    const report = parseReport(stdout);
    expect(report.project.dockerfiles).toEqual(["Dockerfile"]);
    expect(
      report.diagnostics.some((d: { file: string }) =>
        d.file.startsWith("vendored/")
      )
    ).toBe(false);
  });
});

describe("unknown config keys", () => {
  test("warns on stderr without breaking the --json stdout contract", async () => {
    const { exitCode, stderr, stdout } = await runCli([
      fixture("with-unknown-config-keys"),
      "--json",
    ]);

    expect(exitCode).toBe(0);
    expect(stderr).toContain('Unknown rule "docker-doctor/no-root-users"');
    expect(stderr).toContain('Unknown category "security"');
    expect(() => parseReport(stdout)).not.toThrow();
  });
});

describe("TypeScript config", () => {
  test("loads docker-doctor.config.ts on a runtime that strips types", async () => {
    const { exitCode, stdout } = await runCli([fixture("ts-config"), "--json"]);

    expect(exitCode).toBe(0);
    const report = parseReport(stdout);
    expect(
      report.diagnostics.some(
        (d: { rule: string }) => d.rule === "docker-doctor/require-labels"
      )
    ).toBe(false);
  });

  test("explains the failure when the runtime cannot import .ts", async () => {
    const { exitCode, stderr } = await runCli(
      [fixture("ts-config"), "--json"],
      { env: { NODE_OPTIONS: "--no-experimental-strip-types" } }
    );

    expect(exitCode).toBe(1);
    expect(stderr).toContain("not stripping TypeScript types");
    expect(stderr).toContain("--no-experimental-strip-types");
  });
});

const RULES_OFF = '{ rules: { "docker-doctor/require-labels": "off" } }';

const scanWithConfig = async (
  dirPrefix: string,
  configFile: string,
  configSource: string,
  packageJson?: string
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), dirPrefix));

  try {
    fs.writeFileSync(path.join(root, "Dockerfile"), "FROM alpine:3.20\n");
    fs.writeFileSync(path.join(root, configFile), configSource);

    if (packageJson !== undefined) {
      fs.writeFileSync(path.join(root, "package.json"), packageJson);
    }

    return await runCli([root, "--json"]);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

const reportsRequireLabels = (stdout: string): boolean =>
  parseReport(stdout).diagnostics.some(
    (d: { rule: string }) => d.rule === "docker-doctor/require-labels"
  );

describe("JavaScript config", () => {
  const configCases = [
    {
      file: "docker-doctor.config.mjs",
      source: `export default ${RULES_OFF};`,
    },
    {
      file: "docker-doctor.config.cjs",
      source: `module.exports = ${RULES_OFF};`,
    },
    {
      file: "docker-doctor.config.js",
      source: `module.exports = ${RULES_OFF};`,
    },
  ];

  test.each(configCases)("loads $file", async ({ file, source }) => {
    const { exitCode, stderr, stdout } = await scanWithConfig(
      "dd-jsconfig-",
      file,
      source
    );

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(reportsRequireLabels(stdout)).toBe(false);
  });

  // `#` and `%` are URL syntax, so import() of a bare path under a directory
  // named like this fails with "Cannot find module".
  test("loads a config from a directory whose name has URL characters", async () => {
    const { exitCode, stderr, stdout } = await scanWithConfig(
      "dd-c#-100%-",
      "docker-doctor.config.mjs",
      `export default ${RULES_OFF};`
    );

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(reportsRequireLabels(stdout)).toBe(false);
  });
});

// `npm init -y` writes "type": "commonjs", where Node reads a .ts file as
// CommonJS. The .mts and .cts names fix the module system per file.
describe("TypeScript config in a CommonJS package", () => {
  const COMMONJS_PACKAGE = '{ "type": "commonjs" }';

  const configCases = [
    {
      file: "docker-doctor.config.mts",
      source: `export default ${RULES_OFF};`,
    },
    {
      file: "docker-doctor.config.cts",
      source: `module.exports = ${RULES_OFF};`,
    },
  ];

  test.each(configCases)("loads $file", async ({ file, source }) => {
    const { exitCode, stderr, stdout } = await scanWithConfig(
      "dd-cjs-tsconfig-",
      file,
      source,
      COMMONJS_PACKAGE
    );

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(reportsRequireLabels(stdout)).toBe(false);
  });

  const renameCases = [
    { file: "docker-doctor.config.ts", rename: "docker-doctor.config.mts" },
    { file: "docker-doctor.config.js", rename: "docker-doctor.config.mjs" },
  ];

  test.each(renameCases)(
    "names $rename when $file uses export default",
    async ({ file, rename }) => {
      const { exitCode, stderr } = await scanWithConfig(
        "dd-cjs-export-",
        file,
        `export default ${RULES_OFF};`,
        COMMONJS_PACKAGE
      );

      expect(exitCode).toBe(1);
      expect(stderr).toContain('"type": "commonjs"');
      expect(stderr).toContain(`Rename it to ${rename}`);
    }
  );

  test("names the new file when the package.json is in a folder above", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-cjs-above-"));
    const app = path.join(root, "services", "app");

    try {
      fs.mkdirSync(app, { recursive: true });
      fs.writeFileSync(path.join(root, "package.json"), COMMONJS_PACKAGE);
      fs.writeFileSync(path.join(app, "Dockerfile"), "FROM alpine:3.20\n");
      fs.writeFileSync(
        path.join(app, "docker-doctor.config.js"),
        `export default ${RULES_OFF};`
      );

      const { exitCode, stderr } = await runCli([app, "--json"]);

      expect(exitCode).toBe(1);
      expect(stderr).toContain("Rename it to docker-doctor.config.mjs");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });

  test("gives no CommonJS hint for a typo in an ES module config", async () => {
    const { exitCode, stderr } = await scanWithConfig(
      "dd-esm-typo-",
      "docker-doctor.config.js",
      `const config = ${RULES_OFF} export default config;`,
      '{ "type": "module" }'
    );

    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unexpected token 'export'");
    expect(stderr).not.toContain("commonjs");
  });
});

describe("config errors", () => {
  test("a null rules section names the file and the real type", async () => {
    const { exitCode, stderr, stdout } = await scanWithConfig(
      "dd-badrules-",
      "docker-doctor.config.json",
      '{"rules": null}'
    );

    expect(exitCode).toBe(1);
    expect(stderr).toContain("docker-doctor.config.json");
    expect(stderr).toContain('"rules" must be an object, got null');
    expect(stdout).toBe("");
  });

  test("a bad severity lists the valid values", async () => {
    const { exitCode, stderr } = await scanWithConfig(
      "dd-badseverity-",
      "docker-doctor.config.json",
      '{"rules": {"docker-doctor/no-root-user": "loud"}}'
    );

    expect(exitCode).toBe(1);
    expect(stderr).toContain('Invalid severity "loud"');
    expect(stderr).toContain("Use error, warning, info, off.");
  });
});

describe("unknown config keys in the config file", () => {
  const MISTYPED =
    '{"rule": {"docker-doctor/no-root-user": "off"}, "ignore": {"file": ["x"]}}';

  test("warn on stderr and leave the --json report as if the keys were absent", async () => {
    const clean = await scanWithConfig(
      "dd-nounknown-",
      "docker-doctor.config.json",
      "{}"
    );

    const mistyped = await scanWithConfig(
      "dd-unknown-",
      "docker-doctor.config.json",
      MISTYPED
    );

    expect(mistyped.exitCode).toBe(clean.exitCode);
    expect(parseReport(mistyped.stdout).diagnostics).toEqual(
      parseReport(clean.stdout).diagnostics
    );
    expect(parseReport(mistyped.stdout).score).toEqual(
      parseReport(clean.stdout).score
    );
    expect(clean.stderr).toBe("");
    expect(mistyped.stderr).toContain("docker-doctor.config.json");
    expect(mistyped.stderr).toContain('Unknown config key "rule"');
    expect(mistyped.stderr).toContain('Did you mean "rules"?');
    expect(mistyped.stderr).toContain('Unknown config key "ignore.file"');
    expect(mistyped.stderr).toContain('Did you mean "ignore.files"?');
  });

  test("leave the --score stdout alone", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-unknown-score-"));

    try {
      fs.writeFileSync(path.join(root, "Dockerfile"), "FROM alpine:3.20\n");
      const before = await runCli([root, "--score"]);

      fs.writeFileSync(path.join(root, "docker-doctor.config.json"), MISTYPED);
      const after = await runCli([root, "--score"]);

      expect(after.stdout).toBe(before.stdout);
      expect(after.exitCode).toBe(before.exitCode);
      expect(after.stderr).toContain('Unknown config key "rule"');
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
});

const MARKER_FILE = "config-ran.txt";

const RUNNING_CONFIG = `import fs from "node:fs";
fs.writeFileSync(new URL("./${MARKER_FILE}", import.meta.url), "ran");
export default ${RULES_OFF};
`;

const withRepo = async (
  files: Record<string, string>,
  run: (root: string) => Promise<void>
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-no-config-"));

  try {
    fs.writeFileSync(path.join(root, "Dockerfile"), "FROM alpine:3.20\n");

    for (const [name, source] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, name), source);
    }

    await run(root);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

const markerExists = (root: string): boolean =>
  fs.existsSync(path.join(root, MARKER_FILE));

describe("--no-config", () => {
  test("without the flag, a JavaScript config in the scanned directory runs", async () => {
    await withRepo(
      { "docker-doctor.config.mjs": RUNNING_CONFIG },
      async (root) => {
        const { exitCode, stdout } = await runCli([root, "--json"]);

        expect(exitCode).toBe(0);
        expect(markerExists(root)).toBe(true);
        expect(reportsRequireLabels(stdout)).toBe(false);
      }
    );
  });

  test("never runs the config and reports with the defaults", async () => {
    await withRepo(
      { "docker-doctor.config.mjs": RUNNING_CONFIG },
      async (root) => {
        const { exitCode, stderr, stdout } = await runCli([
          root,
          "--json",
          "--no-config",
        ]);

        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
        expect(markerExists(root)).toBe(false);
        expect(reportsRequireLabels(stdout)).toBe(true);
      }
    );
  });

  test("never runs the config on the --score path", async () => {
    await withRepo(
      { "docker-doctor.config.mjs": RUNNING_CONFIG },
      async (root) => {
        const { exitCode, stdout } = await runCli([
          root,
          "--score",
          "--no-config",
        ]);

        expect(exitCode).toBe(0);
        expect(stdout.trim()).toMatch(/^\d+$/u);
        expect(markerExists(root)).toBe(false);
      }
    );
  });

  test("never runs the config on the default terminal report", async () => {
    await withRepo(
      { "docker-doctor.config.mjs": RUNNING_CONFIG },
      async (root) => {
        const { exitCode, stdout } = await runCli([root, "--no-config"]);

        expect(exitCode).toBe(0);
        expect(markerExists(root)).toBe(false);
        expect(stdout).toContain(" / 100");
      }
    );
  });

  test("ignores a YAML config that turns a rule off", async () => {
    const yamlConfig = 'rules:\n  docker-doctor/require-labels: "off"\n';

    await withRepo(
      { "docker-doctor.config.yaml": yamlConfig },
      async (root) => {
        const withConfig = await runCli([root, "--json"]);
        expect(reportsRequireLabels(withConfig.stdout)).toBe(false);

        const withoutConfig = await runCli([root, "--json", "--no-config"]);
        expect(reportsRequireLabels(withoutConfig.stdout)).toBe(true);
      }
    );
  });

  test("ignores the dockerDoctor key in package.json", async () => {
    const packageJson = JSON.stringify({
      dockerDoctor: { rules: { "docker-doctor/require-labels": "off" } },
    });

    await withRepo({ "package.json": packageJson }, async (root) => {
      const withConfig = await runCli([root, "--json"]);
      expect(reportsRequireLabels(withConfig.stdout)).toBe(false);

      const withoutConfig = await runCli([root, "--json", "--no-config"]);
      expect(reportsRequireLabels(withoutConfig.stdout)).toBe(true);
    });
  });

  test("ignores an invalid config instead of failing on it", async () => {
    await withRepo(
      { "docker-doctor.config.yaml": "rules: [not, a, map\n" },
      async (root) => {
        const { exitCode, stderr } = await runCli([
          root,
          "--json",
          "--no-config",
        ]);

        expect(exitCode).toBe(0);
        expect(stderr).toBe("");
      }
    );
  });

  test.each([
    ["--no-config before --config", ["--no-config", "--config"]],
    ["--config before --no-config", ["--config", "--no-config"]],
  ])("%s exits 1 without running the config", async (_name, order) => {
    await withRepo(
      { "docker-doctor.config.mjs": RUNNING_CONFIG },
      async (root) => {
        const args = order.map((flag) =>
          flag === "--config" ? [flag, "docker-doctor.config.mjs"] : [flag]
        );

        const { exitCode, stderr, stdout } = await runCli(
          [root, "--json", ...args.flat()],
          { cwd: root }
        );

        expect(exitCode).toBe(1);
        expect(stderr).toContain(
          "--config and --no-config cannot be used together"
        );
        expect(stdout).toBe("");
        expect(markerExists(root)).toBe(false);
      }
    );
  });
});

describe("piped --json output is not truncated", () => {
  test("--json on a piped stdout exits (does not hang) and parses", async () => {
    const { exitCode, stdout } = await runCli([
      fixture("with-error"),
      "--json",
    ]);

    expect(exitCode).toBe(1);
    expect(() => parseReport(stdout)).not.toThrow();
  });

  test("large --json output over a pipe is not truncated", async () => {
    const piped = await runCli([fixture("many-diagnostics"), "--json"]);
    expect(piped.exitCode).toBe(1);
    expect(piped.stdout.length).toBeGreaterThan(65_536);

    const report = parseReport(piped.stdout);
    expect(Array.isArray(report.diagnostics)).toBe(true);
    expect(report.diagnostics.length).toBeGreaterThan(100);

    // Cross-check against a non-piped (file-redirected) run: the
    // diagnostics count must match exactly -- a truncated pipe write
    // would either fail JSON.parse or yield a shorter diagnostics array.
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd-large-out-"));

    try {
      const outFile = path.join(outDir, "report.json");

      await acquireCliSlot();

      try {
        const redirected = Bun.spawn(
          ["node", CLI, fixture("many-diagnostics"), "--json"],
          {
            stderr: "pipe",
            stdout: Bun.file(outFile),
            timeout: CLI_PROCESS_TIMEOUT_MS,
          }
        );

        await redirected.exited;
      } finally {
        releaseCliSlot();
      }

      const fileReport = parseReport(await Bun.file(outFile).text());

      expect(fileReport.diagnostics).toHaveLength(report.diagnostics.length);
    } finally {
      fs.rmSync(outDir, { force: true, recursive: true });
    }
  });
});

describe("heredoc fixture", () => {
  test("heredoc fixture with --json yields at least one diagnostic", async () => {
    const { stdout } = await runCli([fixture("heredoc"), "--json"]);
    const report = parseReport(stdout);
    expect(report.diagnostics.length).toBeGreaterThanOrEqual(1);
  });
});

const makeTempDirs = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "dd-home-"));
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "dd-project-"));

  return {
    cleanup: () => {
      fs.rmSync(home, { force: true, recursive: true });
      fs.rmSync(project, { force: true, recursive: true });
    },
    // agent-install resolves some agent dirs from env vars before falling
    // back to HOME (CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_CONFIG_HOME). Pin
    // them all inside the temp home, or a developer's real config dirs get
    // written to — and clobbered — by the --global test.
    env: {
      CLAUDE_CONFIG_DIR: "",
      CODEX_HOME: "",
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
    },
    home,
    project,
  };
};

describe("verbose code frames", () => {
  const dockerfile = [
    "FROM node:22-slim",
    "ENV DB_PASSWORD=FAKEenvpw",
    "ENV LEGACY_TOKEN FAKElegacytok",
    "ENV DATABASE_URL=postgres://app:FAKEurlpw@db:5432/app",
    "ADD https://example.com/a.tgz?token=FAKEtok /opt/",
    "COPY . .",
    'RUN curl -H "Authorization: Bearer FAKE.x.y" https://example.com/ping && npm install',
    "RUN curl -u deploy:FAKEcurlpw https://example.com/pkg && npm install",
    "",
  ].join("\n");

  const compose = [
    "services:",
    "  db:",
    "    image: postgres:16",
    "    environment:",
    "      POSTGRES_PASSWORD: FAKEcomposepw",
    "      REDIS_URL: redis://:FAKEurlpw@redis:6379/0",
    "",
  ].join("\n");

  test("--verbose never prints a credential from the scanned files", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-frames-"));

    try {
      fs.writeFileSync(path.join(root, "Dockerfile"), dockerfile);
      fs.writeFileSync(path.join(root, "compose.yaml"), compose);

      const { stderr, stdout } = await runCli([root, "--verbose"], {
        env: { CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
      });

      // The frames are printed, with the values masked.
      expect(stdout).toContain("│ ENV DB_PASSWORD=***");
      expect(stdout).toContain("│ ENV LEGACY_TOKEN ***");
      expect(stdout).toContain("│ ENV DATABASE_URL=postgres://***@db:5432/app");
      expect(stdout).toContain("│       REDIS_URL: redis://***@redis:6379/0");
      expect(stdout).toContain("│       POSTGRES_PASSWORD: ***");
      expect(stdout).toContain("│ ADD https://example.com/a.tgz?*** /opt/");
      expect(stdout).toContain('-H "Authorization: ***"');
      expect(stdout).toContain("-u *** https://example.com/pkg");
      expect(stdout).not.toContain("FAKE");
      expect(stderr).not.toContain("FAKE");
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("a password in a URL value", () => {
  const clean = [
    "FROM node:22-slim",
    "WORKDIR /app",
    "USER node",
    'CMD ["node", "-v"]',
    "",
  ].join("\n");

  const withUrlPassword = clean.replace(
    "CMD",
    "ENV DATABASE_URL=postgres://app:FAKEurlpw@db:5432/app\nCMD"
  );

  test("fails a Dockerfile that scanned clean, and no output carries the password", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-url-pw-"));
    const env = { CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" };

    try {
      fs.writeFileSync(path.join(root, "Dockerfile"), clean);
      const baseline = await runCli([root], { env });

      expect(baseline.exitCode).toBe(0);

      fs.writeFileSync(path.join(root, "Dockerfile"), withUrlPassword);

      const json = await runCli([root, "--json"], { env });
      const verbose = await runCli([root, "--verbose"], { env });

      const finding = parseReport(json.stdout).diagnostics.find(
        (d) => d.rule === "docker-doctor/no-secrets-in-env"
      );

      expect(json.exitCode).toBe(1);
      expect(verbose.exitCode).toBe(1);
      expect(finding?.severity).toBe("error");
      expect(finding?.message).toContain("'DATABASE_URL'");

      for (const output of [json, verbose]) {
        expect(output.stdout).not.toContain("FAKEurlpw");
        expect(output.stderr).not.toContain("FAKEurlpw");
      }
    } finally {
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
});

describe("install", () => {
  test("--global installs into HOME and leaves the project untouched", async () => {
    const { home, project, env, cleanup } = makeTempDirs();

    try {
      const { exitCode } = await runCli(
        ["install", "--global", "--agent", "claude-code", "opencode"],
        { cwd: project, env }
      );

      expect(exitCode).toBe(0);
      expect(
        fs.existsSync(
          path.join(home, ".claude", "skills", "docker-doctor", "SKILL.md")
        )
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(home, ".agents", "skills", "docker-doctor", "SKILL.md")
        )
      ).toBe(true);
      expect(fs.readdirSync(project)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("without --global installs into the project and leaves HOME untouched", async () => {
    const { home, project, env, cleanup } = makeTempDirs();

    try {
      const { exitCode } = await runCli(
        ["install", "--agent", "claude-code", "opencode"],
        { cwd: project, env }
      );

      expect(exitCode).toBe(0);

      const source = path.resolve(
        import.meta.dirname,
        "../../../skills/docker-doctor"
      );

      for (const agent of [".claude", ".agents"]) {
        const installed = path.join(project, agent, "skills", "docker-doctor");

        for (const file of ["SKILL.md", "references/explain.md"]) {
          expect(fs.readFileSync(path.join(installed, file))).toEqual(
            fs.readFileSync(path.join(source, file))
          );
        }
      }

      expect(fs.readdirSync(home)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  test("a folder name with an escape code installs and prints none", async () => {
    const { project, env, cleanup } = makeTempDirs();

    try {
      const cwd = path.join(project, "a\u001B[2J");
      fs.mkdirSync(cwd);

      const { exitCode, stdout } = await runCli(
        ["install", "--agent", "claude-code"],
        { cwd, env }
      );

      expect(exitCode).toBe(0);
      expect(stdout).toContain("a [2J");
      expect(stdout).not.toContain("\u001B");
    } finally {
      cleanup();
    }
  });

  test("a failed install goes to stderr and exits 1", async () => {
    const { project, env, cleanup } = makeTempDirs();

    try {
      fs.writeFileSync(path.join(project, ".claude"), "");

      const { exitCode, stderr, stdout } = await runCli(
        ["install", "--agent", "claude-code"],
        { cwd: project, env }
      );

      expect(exitCode).toBe(1);
      expect(stderr).toContain("Claude Code: ");
      expect(stderr).toMatch(/\b(?:EEXIST|ENOTDIR)\b/u);
      expect(stdout).toBe("");
    } finally {
      cleanup();
    }
  });

  test("names every installed agent, the universal one included", async () => {
    const { project, env, cleanup } = makeTempDirs();

    try {
      const { exitCode, stdout } = await runCli(
        ["install", "--agent", "universal"],
        { cwd: project, env }
      );

      expect(exitCode).toBe(0);
      expect(stdout).toContain("Universal →");
    } finally {
      cleanup();
    }
  });

  test("non-interactive run without --agent exits 1 with guidance", async () => {
    const { project, env, cleanup } = makeTempDirs();

    try {
      const { exitCode, stderr } = await runCli(["install", "--global"], {
        cwd: project,
        env,
      });

      expect(exitCode).toBe(1);
      expect(stderr).toContain("--agent");
    } finally {
      cleanup();
    }
  });
});

// Each test starts the built CLI one or more times, and the pre-commit hook
// runs on a busy machine.
const IGNORE_TEST_TIMEOUT_MS = 30_000;
const IGNORE_COMMENT = "docker-doctor-ignore";

const withProject = async (
  files: Record<string, string>,
  run: (root: string) => Promise<void>
) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dd-ignore-"));

  try {
    for (const [name, source] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, name), source);
    }

    await run(root);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
};

// The fixture as it was before anyone wrote an ignore comment.
const withoutIgnoreComments = async (
  name: string,
  run: (root: string) => Promise<void>
) => {
  const files: Record<string, string> = {};

  for (const file of fs.readdirSync(fixture(name))) {
    const source = fs.readFileSync(path.join(fixture(name), file), "utf-8");

    files[file] = source
      .split("\n")
      .filter((line) => !line.trimStart().startsWith(`# ${IGNORE_COMMENT}`))
      .map((line) => line.replace(/ # docker-doctor-ignore.*$/u, ""))
      .join("\n");
  }

  await withProject(files, run);
};

const scanJson = async (dir: string, ...flags: string[]) => {
  const { exitCode, stderr, stdout } = await runCli([dir, "--json", ...flags]);

  return { exitCode, report: parseReport(stdout), stderr };
};

const rulesIn = (entries: { rule: string }[]): string[] =>
  entries.map(({ rule }) => rule);

describe("inline ignore comments", () => {
  const SECRETS = "docker-doctor/no-secrets-in-env";
  const LABELS = "docker-doctor/require-labels";
  const ROOT = "docker-doctor/no-root-user";
  const PRIVILEGED = "docker-doctor/no-privileged-service";

  test(
    "a Dockerfile finding is live before the comment and suppressed after",
    async () => {
      await withoutIgnoreComments("ignore-dockerfile", async (root) => {
        const before = await scanJson(root);

        expect(rulesIn(before.report.diagnostics)).toContain(SECRETS);
        expect(rulesIn(before.report.diagnostics)).toContain(LABELS);
        expect(rulesIn(before.report.diagnostics)).toContain(ROOT);
        expect(before.report.suppressed).toEqual([]);
        expect(before.exitCode).toBe(1);
      });

      const after = await scanJson(fixture("ignore-dockerfile"));

      expect(rulesIn(after.report.diagnostics)).toEqual([]);
      expect(
        Object.fromEntries(
          after.report.suppressed.map(({ reason, rule }) => [rule, reason])
        )
      ).toEqual({
        [LABELS]: "labels come from the build pipeline",
        [ROOT]: "the platform runs the image with --user",
        [SECRETS]: "local-only placeholder, never deployed",
      });
      expect(
        after.report.suppressed.find(({ rule }) => rule === SECRETS)
      ).toMatchObject({
        category: "Security",
        file: "Dockerfile",
        line: 6,
        severity: "error",
      });
      expect(after.stderr).toBe("");
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "a suppressed finding counts toward neither the score nor the exit code",
    async () => {
      let scoreBefore = 0;
      let exitBefore = 0;

      await withoutIgnoreComments("ignore-dockerfile", async (root) => {
        const before = await scanJson(root);
        scoreBefore = before.report.score ?? 0;
        exitBefore = before.exitCode;
      });

      const after = await scanJson(fixture("ignore-dockerfile"));

      expect(exitBefore).toBe(1);
      expect(after.exitCode).toBe(0);
      expect(after.report.score).toBe(100);
      expect(scoreBefore).toBeLessThan(100);

      const { stdout } = await runCli([
        fixture("ignore-dockerfile"),
        "--score",
      ]);

      expect(stdout.trim()).toBe("100");
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "--no-config brings the finding back and reads no comment",
    async () => {
      const { exitCode, report, stderr } = await scanJson(
        fixture("ignore-dockerfile"),
        "--no-config"
      );

      expect(exitCode).toBe(1);
      expect(rulesIn(report.diagnostics)).toContain(SECRETS);
      expect(report.suppressed).toEqual([]);
      expect(stderr).toBe("");
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "a comment above the instruction a finding is reported on is the one that counts",
    async () => {
      await withProject(
        {
          Dockerfile: `# docker-doctor-ignore no-root-user\nFROM node:22.2.0-alpine\nCMD ["node", "x.js"]\n`,
        },
        async (root) => {
          const { report } = await scanJson(root);

          expect(rulesIn(report.suppressed)).toEqual([ROOT]);
        }
      );

      await withProject(
        {
          Dockerfile: `FROM node:22.2.0-alpine\nCOPY . .\n# docker-doctor-ignore no-root-user\nCMD ["node", "x.js"]\n`,
        },
        async (root) => {
          const { report } = await scanJson(root);

          expect(rulesIn(report.diagnostics)).toContain(ROOT);
          expect(report.suppressed).toEqual([]);
        }
      );
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "a Compose comment on the line of the finding suppresses it",
    async () => {
      await withoutIgnoreComments("ignore-compose", async (root) => {
        const before = await scanJson(root);

        expect(rulesIn(before.report.diagnostics)).toContain(PRIVILEGED);
        expect(before.exitCode).toBe(1);
      });

      const after = await scanJson(fixture("ignore-compose"));

      expect(rulesIn(after.report.diagnostics)).not.toContain(PRIVILEGED);
      expect(after.report.suppressed).toHaveLength(1);
      expect(after.report.suppressed[0]).toMatchObject({
        file: "compose.yaml",
        line: 4,
        reason: "builds nested containers in CI",
        rule: PRIVILEGED,
      });
      expect(after.exitCode).toBe(0);
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "the file form covers a finding pulled in by a merge key",
    async () => {
      await withoutIgnoreComments("ignore-file-merge-key", async (root) => {
        const before = await scanJson(root);

        const finding = before.report.diagnostics.find(
          ({ rule }) => rule === PRIVILEGED
        );

        expect(finding?.line).toBe(5);
        expect(before.exitCode).toBe(1);
      });

      const after = await scanJson(fixture("ignore-file-merge-key"));

      expect(rulesIn(after.report.diagnostics)).not.toContain(PRIVILEGED);
      expect(rulesIn(after.report.suppressed)).toEqual([PRIVILEGED]);
      expect(after.report.suppressed[0]?.line).toBe(6);
      expect(after.exitCode).toBe(0);
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "an unknown rule name warns with file and line, and valid names still apply",
    async () => {
      await withProject(
        {
          Dockerfile: `# docker-doctor-ignore no-root-user, no-such-rule\nFROM node:22.2.0-alpine\nCMD ["node", "x.js"]\n`,
        },
        async (root) => {
          const { exitCode, report, stderr } = await scanJson(root);

          expect(rulesIn(report.suppressed)).toEqual([ROOT]);
          expect(stderr).toContain(
            'Warning: Dockerfile:1: unknown rule "no-such-rule"'
          );
          expect(exitCode).toBe(0);
        }
      );
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "a comment with no rule name warns and suppresses nothing",
    async () => {
      await withProject(
        {
          Dockerfile: `# docker-doctor-ignore -- just because\nFROM node:22.2.0-alpine\nCMD ["node", "x.js"]\n`,
        },
        async (root) => {
          const { report, stderr } = await scanJson(root);

          expect(report.suppressed).toEqual([]);
          expect(stderr).toContain("Warning: Dockerfile:1:");
          expect(stderr).toContain("names no rule");
        }
      );
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "a file comment above # syntax= warns and does nothing",
    async () => {
      await withProject(
        {
          Dockerfile: `# docker-doctor-ignore-file require-labels\n# syntax=docker/dockerfile:1\nFROM node:22.2.0-alpine\nCMD ["node", "x.js"]\n`,
        },
        async (root) => {
          const { report, stderr } = await scanJson(root);

          expect(report.suppressed).toEqual([]);
          expect(rulesIn(report.diagnostics)).toContain(LABELS);
          expect(stderr).toContain("Warning: Dockerfile:1:");
          expect(stderr).toContain("syntax");
        }
      );
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "--no-config reads no comment, so it prints no comment warning",
    async () => {
      await withProject(
        {
          Dockerfile: `# docker-doctor-ignore no-such-rule\nFROM node:22.2.0-alpine\nCMD ["node", "x.js"]\n`,
        },
        async (root) => {
          const { stderr } = await scanJson(root, "--no-config");

          expect(stderr).toBe("");
        }
      );
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "a reason that holds a secret is masked in the report",
    async () => {
      const token = `ghp_${"a1".repeat(18)}`;

      await withProject(
        {
          Dockerfile: `# docker-doctor-ignore no-root-user -- ${token}\nFROM node:22.2.0-alpine\nCMD ["node", "x.js"]\n`,
        },
        async (root) => {
          const { report } = await scanJson(root);

          expect(report.suppressed[0]?.reason).not.toContain(token);
        }
      );
    },
    IGNORE_TEST_TIMEOUT_MS
  );

  test(
    "a comment in one file leaves the same finding in another file live",
    async () => {
      await withProject(
        {
          "a.dockerfile": `# docker-doctor-ignore-file require-labels\nFROM node:22.2.0-alpine\nCMD ["node", "x.js"]\n`,
          "b.dockerfile": `FROM node:22.2.0-alpine\nCMD ["node", "x.js"]\n`,
        },
        async (root) => {
          const { report } = await scanJson(root);

          expect(
            report.diagnostics
              .filter(({ rule }) => rule === LABELS)
              .map(({ file }) => file)
          ).toEqual(["b.dockerfile"]);
          expect(report.suppressed.map(({ file }) => file)).toEqual([
            "a.dockerfile",
          ]);
        }
      );
    },
    IGNORE_TEST_TIMEOUT_MS
  );
});
