/** What the CLI has and does, read from its help and from real scans. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../packages/core/src/index";
import { readRepoFile, ROOT } from "./docs-text";

const CLI_SOURCE = "packages/docker-doctor/src";

interface CliRun {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}

/** Runs the CLI from source with a home folder and a PATH of its own. */
const runCli = async (args: readonly string[]): Promise<CliRun> => {
  const child = Bun.spawn(
    [process.execPath, path.join(ROOT, CLI_SOURCE, "cli.ts"), ...args],
    {
      cwd: ROOT,
      env: { HOME: tmpdir(), NO_COLOR: "1", PATH: "" },
      stderr: "pipe",
      stdin: "ignore",
      stdout: "pipe",
    }
  );

  const [exitCode, stderr, stdout] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
  ]);

  return { exitCode, stderr, stdout };
};

export interface CliOption {
  readonly choices: readonly string[];
  readonly fallback: string | undefined;
  readonly long: string;
  readonly short: string | undefined;
  readonly value: "many" | "none" | "one";
}

export interface CliCommand {
  /** The default of each argument that has one. */
  readonly argumentDefaults: ReadonlyMap<string, string>;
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

const defaultIn = (line: string): string | undefined =>
  /\bdefault: "(?<value>[^"]*)"\)/u.exec(line)?.groups?.value;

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
          fallback: defaultIn(line),
          long,
          short,
          value: valueCount(value),
        },
      ];
};

const firstWord = (line: string): string => line.trim().split(" ")[0] ?? "";

export const parseHelp = (help: string): CliCommand => ({
  argumentDefaults: new Map(
    helpSection(help, "Arguments").flatMap((line) => {
      const fallback = defaultIn(line);

      return fallback === undefined ? [] : [[firstWord(line), fallback]];
    })
  ),
  options: helpSection(help, "Options").flatMap(parseOption),
  subcommands: helpSection(help, "Commands")
    .map(firstWord)
    .filter((name) => name !== "" && name !== "help"),
});

const readCommands = async (
  words: readonly string[]
): Promise<[string, CliCommand][]> => {
  const { stdout } = await runCli([...words, "--help"]);
  const command = parseHelp(stdout);

  const nested = await Promise.all(
    command.subcommands.map(
      async (name) => await readCommands([...words, name])
    )
  );

  return [[words.join(" "), command], ...nested.flat()];
};

/** Each command by its name, with "" for the scan. */
export const CLI_COMMANDS: ReadonlyMap<string, CliCommand> = new Map(
  await readCommands([])
);

const folder = mkdtempSync(path.join(tmpdir(), "docker-doctor-docs-"));

// A config imports the package, which a checkout has not built.
const packageDir = path.join(folder, "node_modules/@docker-doctor/cli");

mkdirSync(packageDir, { recursive: true });

writeFileSync(
  path.join(packageDir, "index.ts"),
  `export * from ${JSON.stringify(path.join(ROOT, "packages/docker-doctor/src/index.ts"))};\n`
);

export const removeProjects = (): void => {
  rmSync(folder, { force: true, recursive: true });
};

type ProjectFiles = Readonly<Record<string, string>>;

const makeProject = (files: ProjectFiles): string => {
  const dir = mkdtempSync(path.join(folder, "project-"));

  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(dir, name), content);
  }

  return dir;
};

/** Runs `create` once for each key, so a page is not scanned twice. */
const memoize = <Value>(): ((
  key: string,
  create: () => Promise<Value>
) => Promise<Value>) => {
  const values = new Map<string, Promise<Value>>();

  return async (key, create) => {
    const value = values.get(key) ?? create();
    values.set(key, value);

    return await value;
  };
};

const scanOnce = memoize<CliRun>();

/** Scans a folder. */
const scanFolder = async (
  dir: string,
  flags: readonly string[]
): Promise<CliRun> =>
  await scanOnce(
    JSON.stringify([dir, flags]),
    async () => await runCli([dir, ...flags])
  );

/** Scans a folder of the repository. */
export const scanFixture = async (
  dir: string,
  flags: readonly string[] = []
): Promise<CliRun> => await scanFolder(path.join(ROOT, dir), flags);

const projects = new Map<string, string>();

/** Scans a new folder with these files. */
export const scan = async (
  files: ProjectFiles,
  flags: readonly string[] = []
): Promise<CliRun> => {
  const key = JSON.stringify(files);
  const dir = projects.get(key) ?? makeProject(files);
  projects.set(key, dir);

  return await scanFolder(dir, flags);
};

interface LoadedConfig {
  readonly keys: readonly string[];
  readonly problem: string | null;
  readonly warnings: readonly string[];
}

const loadOnce = memoize<LoadedConfig>();

/** What the CLI says about a config file. The folder reads as `/repo`. */
export const readConfig = async (
  name: string,
  code: string
): Promise<LoadedConfig> =>
  await loadOnce(JSON.stringify([name, code]), async () => {
    const dir = makeProject({ [name]: code });
    const warnings: string[] = [];

    try {
      const config = await loadConfig(dir, undefined, (message) => {
        warnings.push(message.replaceAll(dir, "/repo"));
      });

      return { keys: Object.keys(config), problem: null, warnings };
    } catch (error: unknown) {
      return {
        keys: [],
        problem: String(error).replaceAll(dir, "/repo"),
        warnings,
      };
    }
  });

const CONFIG_EXTENSIONS = [
  "cjs",
  "cts",
  "js",
  "json",
  "json5",
  "jsonc",
  "mjs",
  "mts",
  "toml",
  "ts",
  "yaml",
  "yml",
];

const nameBrokenConfig = async (dir: string): Promise<string | undefined> => {
  try {
    await loadConfig(dir);

    return undefined;
  } catch (error: unknown) {
    return /(?<name>docker-doctor\.config\.\w+|package\.json)\b/u.exec(
      String(error)
    )?.groups?.name;
  }
};

// Every file is broken, so the error names the one that was picked. Without
// that file, the next error names the next one.
const pickConfigs = async (dir: string): Promise<string[]> => {
  const name = await nameBrokenConfig(dir);

  if (name === undefined || !existsSync(path.join(dir, name))) {
    return [];
  }

  rmSync(path.join(dir, name));

  return [name, ...(await pickConfigs(dir))];
};

const orderOnce = memoize<readonly string[]>();

/** The names of the config files, in the order the CLI looks for them. */
export const readConfigOrder = async (): Promise<readonly string[]> =>
  await orderOnce("", async () => {
    const names = CONFIG_EXTENSIONS.map(
      (extension) => [`docker-doctor.config.${extension}`, "{ broken"] as const
    );

    return await pickConfigs(
      makeProject({
        ...Object.fromEntries(names),
        "package.json": '{ "dockerDoctor": [] }',
      })
    );
  });

/** The exit code of a scan that could not parse a file. */
export const readIncompleteExitCode = async (): Promise<number> => {
  const { exitCode } = await scan({ Dockerfile: "FROM node:22\nUSR root\n" });

  return exitCode;
};

const EXIT_CODE_RE = /(?:\bexit\(|exitCode = |_EXIT_CODE = )(?<code>\d+)/gu;

const namedExitCodes = (): number[] =>
  readdirSync(path.join(ROOT, CLI_SOURCE), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => [
      ...readRepoFile(path.join(CLI_SOURCE, file)).matchAll(EXIT_CODE_RE),
    ])
    .map(({ groups }) => Number(groups?.code));

const codesOnce = memoize<ReadonlySet<number>>();

/** The codes the source of the CLI names, and the ones its scans return. */
export const readExitCodes = async (): Promise<ReadonlySet<number>> =>
  await codesOnce("", async () => {
    const incomplete = await readIncompleteExitCode();

    const { exitCode: failed } = await scan({
      Dockerfile: "FROM node:22\nENV DB_PASSWORD=example\n",
    });

    return new Set([0, failed, incomplete, ...namedExitCodes()]);
  });
