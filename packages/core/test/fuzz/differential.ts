import path from "node:path";
import { pathToFileURL } from "node:url";

import type {
  createComposeLocator,
  parseDockerfile,
  parseDockerfileDirectives,
  parseDotEnv,
  readComposeFile,
  runComposeFiles,
  runDockerfileRules,
} from "../../src/index";
import type { createIgnoreMatcher } from "../../src/project-info/ignore";
import { readWholeNumber } from "./arguments";
import type { Project } from "./generate-project";
import { generateIgnore, PROJECTS } from "./generate-project";
import { createRandom } from "./random";

// Usage: bun test/fuzz/differential.ts <core before> <core after> [seed] [inputs] [start]
// Each core is a `packages/core` folder. Prints what the first one reports and the
// second one does not, and the other way round, with the shortest input of each
// group. A person has to say why each group is right.
const [
  before = "",
  after = "",
  seedText = "1",
  inputsText = "10000",
  startText = "0",
] = process.argv.slice(2);

const seed = readWholeNumber(seedText);
const inputs = readWholeNumber(inputsText);
const start = readWholeNumber(startText);
const end = readWholeNumber(String(start + inputs));

if (before === "" || after === "") {
  throw new Error("Name two packages/core folders");
}

interface Ignores {
  createIgnoreMatcher: typeof createIgnoreMatcher;
}

interface Core extends Ignores {
  createComposeLocator: typeof createComposeLocator;
  parseDockerfile: typeof parseDockerfile;
  parseDockerfileDirectives: typeof parseDockerfileDirectives;
  parseDotEnv: typeof parseDotEnv;
  readComposeFile: typeof readComposeFile;
  runComposeFiles: typeof runComposeFiles;
  runDockerfileRules: typeof runDockerfileRules;
}

const holds = (loaded: unknown, name: string): loaded is object =>
  typeof loaded === "object" && loaded !== null && name in loaded;

const isIndex = (loaded: unknown): loaded is Omit<Core, keyof Ignores> =>
  holds(loaded, "runComposeFiles");

const isIgnore = (loaded: unknown): loaded is Ignores =>
  holds(loaded, "createIgnoreMatcher");

const load = async (folder: string): Promise<Core> => {
  const urlOf = (file: string): string =>
    pathToFileURL(path.resolve(folder, "src", file)).href;

  const index: unknown = await import(urlOf("index.ts"));
  const ignore: unknown = await import(urlOf("project-info/ignore.ts"));

  if (!isIndex(index) || !isIgnore(ignore)) {
    throw new Error(`${folder} is not a packages/core folder`);
  }

  return { ...index, ...ignore };
};

const DOCKERFILE_RE = /(?:^|\/)Dockerfile$/u;

/** The findings of a scan, as `rule file:line`, and `threw error file`. */
const scanProject = (core: Core, project: Project): string[] => {
  const projectFiles = Object.keys(project);
  const thrown: string[] = [];

  const attempt = <T>(file: string, work: () => T): T | null => {
    try {
      return work();
    } catch (error) {
      thrown.push(`threw ${error instanceof Error ? error.name : ""} ${file}`);

      return null;
    }
  };

  const dotenv = attempt(".env", () => core.parseDotEnv(project[".env"] ?? ""));

  const dockerfiles = new Map(
    projectFiles
      .filter((file) => DOCKERFILE_RE.test(file))
      .flatMap((file) => {
        const read = attempt(file, () => ({
          directives: core.parseDockerfileDirectives(project[file]),
          instructions: core.parseDockerfile(project[file], file),
        }));

        return read === null ? [] : [[file, read] as const];
      })
  );

  const sources = projectFiles
    .filter((file) => file.endsWith(".yaml"))
    .flatMap((file) => {
      const read = attempt(file, () => ({
        compose: core.readComposeFile(project[file], file),
        dotenv: dotenv ?? undefined,
        file,
        locate: core.createComposeLocator(project[file]),
      }));

      return read === null ? [] : [read];
    });

  const findings = [
    ...[...dockerfiles].flatMap(([file, { directives, instructions }]) =>
      core.runDockerfileRules(
        instructions,
        file,
        projectFiles,
        undefined,
        undefined,
        directives
      )
    ),
    ...[
      ...core.runComposeFiles(sources, { dockerfiles, projectFiles }).values(),
    ].flat(),
  ];

  return [
    ...thrown,
    ...findings.map(({ file, line, rule }) => `${rule} ${file}:${line}`),
  ];
};

/** What `found` has more often than `other`. */
const subtract = (found: string[], other: string[]): string[] => {
  const rest = [...other];

  return found.filter((finding) => {
    const at = rest.indexOf(finding);

    if (at !== -1) {
      rest.splice(at, 1);
    }

    return at === -1;
  });
};

interface Group {
  findings: number;
  inputs: number;
  shortest: string;
}

const groups = new Map<string, Group>();

const count = (name: string, findings: number, input: string): void => {
  const group = groups.get(name) ?? { findings: 0, inputs: 0, shortest: input };

  groups.set(name, {
    findings: group.findings + findings,
    inputs: group.inputs + 1,
    shortest: input.length < group.shortest.length ? input : group.shortest,
  });
};

const compare = (
  aim: string,
  [left, right]: readonly [string[], string[]],
  input: string
): void => {
  for (const [side, only] of [
    ["lost", subtract(left, right)],
    ["gained", subtract(right, left)],
  ] as const) {
    for (const rule of new Set(
      only.map((finding) => finding.split(" ", 1)[0])
    )) {
      count(
        `${side} ${rule} (${aim})`,
        only.filter((finding) => finding.startsWith(`${rule} `)).length,
        `${only.join("\n")}\n${input}`
      );
    }
  }
};

const [first, second] = await Promise.all([load(before), load(after)]);

for (let index = start; index < end; index += 1) {
  for (const [aim, generate] of Object.entries(PROJECTS)) {
    const project = generate(createRandom(seed, index));

    compare(
      aim,
      [scanProject(first, project), scanProject(second, project)],
      `index ${index}\n${Object.entries(project)
        .map(([file, content]) => `--- ${file}\n${content}`)
        .join("")}`
    );
  }

  const { path: file, pattern } = generateIgnore(createRandom(seed, index));

  const scans = (core: Core): string[] =>
    core.createIgnoreMatcher([pattern])(file) ? [] : ["ignore.files path"];

  compare(
    "ignore",
    [scans(first), scans(second)],
    `index ${index}\n${JSON.stringify({ file, pattern })}`
  );
}

for (const [name, { findings, inputs: found, shortest }] of [
  ...groups,
].toSorted(([left], [right]) => right.localeCompare(left))) {
  console.log(
    `${name}: ${findings} findings in ${found} inputs\n${shortest}\n`
  );
}

console.log(
  `seed ${seed}, ${inputs} inputs of each aim, ${groups.size} groups`
);
