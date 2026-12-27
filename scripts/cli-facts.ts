/** What the CLI has and does, read from its help and from real scans. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../packages/core/src/index";
import { ROOT } from "./docs-text";

const folder = mkdtempSync(path.join(tmpdir(), "docker-doctor-docs-"));

export const removeProjects = (): void => {
  rmSync(folder, { force: true, recursive: true });
};

const makeProject = (files: Readonly<Record<string, string>>): string => {
  const dir = mkdtempSync(path.join(folder, "project-"));

  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content);
  }

  return dir;
};

const home = path.join(folder, "home");

mkdirSync(home);

interface CliRun {
  readonly exitCode: number;
  readonly stdout: string;
}

/** Runs the CLI from source with a home folder and a PATH of its own. */
const runCli = async (args: readonly string[]): Promise<CliRun> => {
  const child = Bun.spawn(
    [
      process.execPath,
      path.join(ROOT, "packages/docker-doctor/src/cli.ts"),
      ...args,
    ],
    {
      cwd: ROOT,
      env: { HOME: home, NO_COLOR: "1", PATH: "", TMPDIR: folder },
      stderr: "ignore",
      stdin: "ignore",
      stdout: "pipe",
    }
  );

  const [exitCode, stdout] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);

  return { exitCode, stdout };
};

export interface CliOption {
  readonly choices: readonly string[];
  readonly fallback: string | undefined;
  readonly long: string;
  readonly short: string | undefined;
  readonly value: "many" | "none" | "one";
}

export interface CliCommand {
  readonly options: readonly CliOption[];
  readonly subcommands: readonly string[];
}

const OPTION_RE =
  /^ {2}(?:(?<short>-\w), )?(?<long>--[\w-]+)(?: <(?<value>[^>]+)>)?/u;

const helpSection = (help: string, title: string): string[] => {
  const body = help.split(`\n${title}:\n`)[1]?.split("\n\n")[0] ?? "";

  // Commander wraps a long description onto lines with a deeper indent.
  return body.replaceAll(/\n {3,}/gu, " ").split("\n");
};

const valueCount = (value: string | undefined): CliOption["value"] => {
  if (value === undefined) {
    return "none";
  }

  return value.endsWith("...") ? "many" : "one";
};

const parseOption = (line: string): CliOption[] => {
  const { long, short, value } = OPTION_RE.exec(line)?.groups ?? {};
  const choices = /\(choices: (?<list>(?:"[^"]*",? ?)+)/u.exec(line);

  return long === undefined
    ? []
    : [
        {
          choices: [
            ...(choices?.groups?.list ?? "").matchAll(/"(?<name>[^"]*)"/gu),
          ].map(({ groups }) => groups?.name ?? ""),
          fallback: /\bdefault: "(?<value>[^"]*)"\)/u.exec(line)?.groups?.value,
          long,
          short,
          value: valueCount(value),
        },
      ];
};

const parseHelp = (help: string): CliCommand => ({
  options: helpSection(help, "Options").flatMap(parseOption),
  subcommands: helpSection(help, "Commands")
    .map((line) => line.trim().split(" ")[0] ?? "")
    .filter((name) => name !== ""),
});

const readCommands = async (
  words: readonly string[]
): Promise<[string, CliCommand][]> => {
  const { stdout } = await runCli([...words, "--help"]);
  const command = parseHelp(stdout);

  const nested = await Promise.all(
    command.subcommands
      .filter((name) => name !== "help")
      .map(async (name) => await readCommands([...words, name]))
  );

  return [[words.join(" "), command], ...nested.flat()];
};

type Project = Readonly<Record<string, string>>;

/** A config that gets this signal while the scan loads it. */
const signalConfig = (signal: string) => ({
  "docker-doctor.config.mjs": `process.kill(process.pid, "${signal}");
await new Promise((resolve) => { setTimeout(resolve, 20_000); });
`,
});

const readExitCodes = async (): Promise<number[]> => {
  const projects: readonly Project[] = [
    {},
    { Dockerfile: "FROM node:22\nENV DB_PASSWORD=example\n" },
    // No reader of YAML takes these. A Dockerfile parser can learn to skip a
    // line that it does not know, so a broken Dockerfile is no such file.
    { "compose.yaml": "services: [\n" },
    { "compose.yaml": 'services: "web\n' },
    { "compose.yaml": "services: }\n" },
    signalConfig("SIGHUP"),
    signalConfig("SIGINT"),
    signalConfig("SIGQUIT"),
    signalConfig("SIGTERM"),
  ];

  const runs = await Promise.all(
    projects.map(async (files) => await runCli([makeProject(files)]))
  );

  return runs.map(({ exitCode }) => exitCode);
};

const [commands, exitCodes] = await Promise.all([
  readCommands([]),
  readExitCodes(),
]);

/** Each command by its name, with "" for the scan. */
export const CLI_COMMANDS: ReadonlyMap<string, CliCommand> = new Map(commands);

/**
 * The exit codes of real scans: of nothing, of a finding, of three files that do
 * not parse, and of one scan for each signal that ends it.
 */
export const SCAN_EXIT_CODES: readonly number[] = exitCodes;

/** What the CLI says against a JSON or YAML config. It only parses these. */
export const configProblems = async (
  extension: "json" | "yaml",
  code: string
): Promise<string[]> => {
  const dir = makeProject({ [`docker-doctor.config.${extension}`]: code });
  const problems: string[] = [];

  try {
    await loadConfig(dir, undefined, (message) => {
      problems.push(message);
    });
  } catch (error: unknown) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  return problems.map((problem) => problem.replaceAll(`${dir}/`, ""));
};
