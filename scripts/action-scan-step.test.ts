import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Runs the shell of action.yml's scan step against a stand-in for `npm`, so
// the tests can assert what the step prints and writes without a GitHub
// runner.
const ACTION_FILE = path.join(import.meta.dir, "..", "action.yml");
const RUN_INDENT = "        ";

// The block scalar under `run: |` of the step with `id: scan`.
const scanStepScript = (): string => {
  const lines = fs.readFileSync(ACTION_FILE, "utf-8").split("\n");
  const start = lines.indexOf("      run: |", lines.indexOf("      id: scan"));
  const body: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (line !== "" && !line.startsWith(RUN_INDENT)) {
      break;
    }

    body.push(line.slice(RUN_INDENT.length));
  }

  return body.join("\n");
};

interface ScanInputs {
  config?: string;
  directory?: string;
}

const runScanStep = async (
  fakeNpm: string,
  { config = "", directory = "." }: ScanInputs = {}
) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dd-action-"));

  try {
    const bin = path.join(temp, "bin");
    const runnerTemp = path.join(temp, "runner-temp");
    const workspace = path.join(temp, "workspace");

    for (const dir of [bin, runnerTemp, workspace]) {
      fs.mkdirSync(dir);
    }

    fs.writeFileSync(path.join(bin, "npm"), fakeNpm, { mode: 0o755 });
    const outputFile = path.join(temp, "github-output");
    fs.writeFileSync(outputFile, "");

    const proc = Bun.spawn(["bash", "-c", scanStepScript()], {
      cwd: workspace,
      env: {
        ...process.env,
        GITHUB_OUTPUT: outputFile,
        GITHUB_WORKSPACE: workspace,
        INPUT_CONFIG: config,
        INPUT_DIRECTORY: directory,
        INPUT_VERSION: "latest",
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        RUNNER_TEMP: runnerTemp,
      },
      stderr: "pipe",
      stdout: "pipe",
    });

    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    const reportFile = path.join(runnerTemp, "docker-doctor-report.json");

    return {
      exitCode,
      files: [...fs.readdirSync(workspace), ...fs.readdirSync(runnerTemp)],
      outputs: fs.readFileSync(outputFile, "utf-8"),
      report: fs.existsSync(reportFile)
        ? fs.readFileSync(reportFile, "utf-8")
        : "",
      runnerTemp,
      stdout,
      workspace,
    };
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
};

// Echoes where it ran and what it got as the report, so a test can check
// both.
const RECORDING_NPM = '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@"\n';

// The step runs under bash, which Windows runners provide but a Windows
// developer machine may not.
describe.skipIf(process.platform === "win32")("action.yml scan step", () => {
  test("prints the CLI's stderr even when a report was written", async () => {
    const { exitCode, outputs, stdout } = await runScanStep(
      '#!/bin/sh\necho \'{"diagnostics":[]}\'\necho "Warning: Unknown rule \\"docker-doctor/nope\\" in config" >&2\nexit 2\n'
    );

    expect(exitCode).toBe(0);
    expect(outputs).toContain("exit-status=2");
    expect(stdout).toContain('Warning: Unknown rule "docker-doctor/nope"');
    expect(stdout).not.toContain("without producing a JSON report");
  });

  test("switches workflow commands off while the stderr prints", async () => {
    const { stdout } = await runScanStep(
      '#!/bin/sh\necho "{}"\necho "::error::forged by a scanned file" >&2\n'
    );

    const lines = stdout.split("\n");

    const stop = lines.findIndex((line) =>
      line.startsWith("::stop-commands::")
    );

    const forged = lines.indexOf("::error::forged by a scanned file");
    const token = lines[stop].slice("::stop-commands::".length);
    const resume = lines.indexOf(`::${token}::`);

    expect(token.length).toBeGreaterThanOrEqual(32);
    expect(stop).toBeGreaterThan(-1);
    expect(forged).toBeGreaterThan(stop);
    expect(resume).toBeGreaterThan(forged);
  });

  test("switches workflow commands back on after a last line with no newline", async () => {
    const { stdout } = await runScanStep(
      '#!/bin/sh\necho "{}"\nprintf "killed half way" >&2\n'
    );

    const lines = stdout.split("\n");

    const token = lines
      .find((line) => line.startsWith("::stop-commands::"))
      ?.slice("::stop-commands::".length);

    expect(token).toBeDefined();
    expect(lines).toContain(`::${token}::`);
    expect(lines).toContain("::endgroup::");
  });

  test("still warns when no report was produced", async () => {
    const { exitCode, outputs, stdout } = await runScanStep(
      '#!/bin/sh\necho "npm error 404" >&2\nexit 1\n'
    );

    expect(exitCode).toBe(0);
    expect(outputs).toContain("exit-status=1");
    expect(stdout).toContain("without producing a JSON report");
    expect(stdout).toContain("npm error 404");
  });

  test("prints nothing extra when the CLI was quiet", async () => {
    const { stdout } = await runScanStep('#!/bin/sh\necho "{}"\n');

    expect(stdout).not.toContain("::group::");
  });

  test("runs npm outside the checkout, so its .npmrc cannot pick the registry", async () => {
    const { report, runnerTemp, workspace } = await runScanStep(RECORDING_NPM, {
      config: "ci/docker-doctor.config.json",
      directory: "services/api",
    });

    const [cwd, ...args] = report.trimEnd().split("\n");

    expect(cwd).toBe(runnerTemp);
    expect(args).toEqual([
      "exec",
      "--yes",
      "--registry=https://registry.npmjs.org/",
      "--userconfig=/dev/null",
      "--package=@docker-doctor/cli@latest",
      "--",
      "docker-doctor",
      path.join(workspace, "services/api"),
      "--json",
      "--config",
      path.join(workspace, "ci/docker-doctor.config.json"),
    ]);
  });

  // The stand-in writes its arguments NUL-separated, so a newline in one
  // cannot pass for two.
  test.each([
    "a b",
    "it's",
    'say "hi"',
    "$(touch pwned)",
    "`touch pwned`",
    "a;touch pwned",
    "a&touch pwned|x>pwned",
    "new\nline",
    "-x",
    "--json",
    "*",
    "a\\b",
    "บริการ",
  ])("passes %j to the CLI as one path and runs none of it", async (name) => {
    const { exitCode, files, report, workspace } = await runScanStep(
      '#!/bin/sh\nprintf "%s\\0" "$@"\n',
      { config: `${name}.json`, directory: name }
    );

    expect(exitCode).toBe(0);
    expect(report.split("\0").slice(-5)).toEqual([
      path.join(workspace, name),
      "--json",
      "--config",
      path.join(workspace, `${name}.json`),
      "",
    ]);
    expect(files).not.toContain("pwned");
  });

  test("keeps an absolute directory as given", async () => {
    const { report } = await runScanStep(RECORDING_NPM, {
      directory: "/srv/app",
    });

    expect(report).toContain("\n/srv/app\n");
  });
});
