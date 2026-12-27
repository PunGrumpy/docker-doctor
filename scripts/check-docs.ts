/**
 * Checks what the docs name against the code: CLI commands and flags, rule
 * ids, exit codes, links, `bun run` scripts and repository paths.
 * `check-docs.test.ts` runs it over every page, so CI fails on drift.
 */
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  allRules,
  closestMatch,
  findRuleByName,
} from "../packages/core/src/index";
import { getSkillAgentTypes } from "../packages/docker-doctor/src/agents/skill-install";
import type { Doc, DocParts, Snippet } from "./docs-text";
import {
  DOCS_DIR,
  GENERATED_RULES_DIR,
  readRepoFile,
  ROOT,
  splitDoc,
} from "./docs-text";

const CLI = path.join(ROOT, "packages/docker-doctor/src/cli.ts");
const SITE = "https://docker-doctor.vercel.app";

interface CliRun {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}

/** Runs the CLI from source with a home folder and a PATH of its own. */
export const runCli = (args: readonly string[], cwd = ROOT): CliRun => {
  const { exitCode, stderr, stdout } = Bun.spawnSync(
    [process.execPath, CLI, ...args],
    {
      cwd,
      env: { HOME: tmpdir(), NO_COLOR: "1", PATH: "" },
      stdin: "ignore",
    }
  );

  return { exitCode, stderr: stderr.toString(), stdout: stdout.toString() };
};

export interface CliOption {
  readonly choices: readonly string[];
  readonly long: string;
  readonly short: string | undefined;
  readonly value: "many" | "none" | "one";
}

interface CliCommand {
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

export const parseHelp = (help: string): CliCommand => ({
  options: helpSection(help, "Options").flatMap((line) => {
    const { long, short, value } = OPTION_RE.exec(line)?.groups ?? {};

    if (long === undefined) {
      return [];
    }

    const choices = /\(choices: (?<list>(?:"[^"]*",? ?)+)/u.exec(line);

    return [
      {
        choices: [
          ...(choices?.groups?.list ?? "").matchAll(/"(?<name>[^"]*)"/gu),
        ].map(({ groups }) => groups?.name ?? ""),
        long,
        short,
        value: valueCount(value),
      },
    ];
  }),
  subcommands: helpSection(help, "Commands")
    .map((line) => line.trim().split(" ")[0] ?? "")
    .filter((name) => name !== "" && name !== "help"),
});

const readCliCommands = (): ReadonlyMap<string, CliCommand> => {
  const commands = new Map<string, CliCommand>();

  const visit = (name: string): void => {
    const words = name.split(" ").filter(Boolean);
    const command = parseHelp(runCli([...words, "--help"]).stdout);
    commands.set(name, command);

    for (const subcommand of command.subcommands) {
      visit([...words, subcommand].join(" "));
    }
  };

  visit("");

  return commands;
};

/** Each command by its name, with "" for the scan. */
export const CLI_COMMANDS = readCliCommands();

const isPlaceholder = (word: string): boolean => /^[<[]/u.test(word);

const checkValue = (option: CliOption, value: string): string[] => {
  if (isPlaceholder(value)) {
    return [];
  }

  if (option.choices.length > 0 && !option.choices.includes(value)) {
    return [`${option.long} does not take "${value}"`];
  }

  return option.long === "--agent" &&
    !getSkillAgentTypes().some((agent) => agent === value)
    ? [`"${value}" is not an agent id`]
    : [];
};

const checkPositional = (name: string, words: readonly string[]): string[] => {
  const limit = name === "" || name === "rules explain" ? 1 : 0;
  const [first = ""] = words;

  if (words.length > limit) {
    return [`"${words[limit]}" is an extra argument`];
  }

  if (words.length === 0 || isPlaceholder(first)) {
    return [];
  }

  if (name === "rules explain") {
    return findRuleByName(first) ? [] : [`"${first}" is not a rule`];
  }

  return /[./]/u.test(first) ? [] : [`"${first}" is not a command`];
};

/** Checks the words behind `docker-doctor` in a command. */
export const checkArguments = (args: string): string[] => {
  const words = args.split(/\s+/u).filter(Boolean);
  const problems: string[] = [];
  const positional: string[] = [];
  let name = "";
  let reading: CliOption | undefined;

  for (const word of words) {
    const command = CLI_COMMANDS.get(name);
    const [flag = "", assigned] = word.split("=", 2);

    if (word.startsWith("-")) {
      const option = command?.options.find(
        ({ long, short }) => long === flag || short === flag
      );

      if (option === undefined) {
        problems.push(`docker-doctor ${name} has no flag ${flag}`);
      } else if (assigned !== undefined) {
        problems.push(...checkValue(option, assigned));
      }

      reading =
        assigned === undefined && option?.value !== "none" ? option : undefined;
    } else if (reading !== undefined) {
      problems.push(...checkValue(reading, word));
      reading = reading.value === "many" ? reading : undefined;
    } else if (
      positional.length === 0 &&
      command?.subcommands.includes(word) === true
    ) {
      name = `${name} ${word}`.trim();
    } else {
      positional.push(word);
    }
  }

  return [...problems, ...checkPositional(name, positional)];
};

const INVOCATION_RES = [
  /\b(?:npx|bunx)(?: --yes| -y)* @docker-doctor\/cli(?:@[\w.-]+)?(?=[ )]|$)(?<args>.*)/gu,
  /(?<![\w/.@-])docker-doctor(?=[ )]|$)(?<args>.*)/gu,
];

const SHELL_END_RE = /\)|\s(?:[|;#]|&&|[<>](?=\s))/u;
const COMMAND_LANGS = new Set(["bash", "console", "sh", "yaml"]);

const fenceLines = (
  { fences }: DocParts,
  langs?: ReadonlySet<string>
): Snippet[] =>
  fences
    .filter(({ lang }) => langs?.has(lang) !== false)
    .flatMap(({ code, line }) =>
      code.split("\n").map((text, index) => ({ line: line + index, text }))
    );

type Check = (parts: DocParts, doc: Doc) => Snippet[];

const checkCommands: Check = (parts) =>
  [...fenceLines(parts, COMMAND_LANGS), ...parts.inlineCode].flatMap(
    ({ line, text }) =>
      INVOCATION_RES.flatMap((pattern) => [...text.matchAll(pattern)]).flatMap(
        ({ groups }) =>
          checkArguments((groups?.args ?? "").split(SHELL_END_RE)[0] ?? "").map(
            (problem) => ({ line, text: problem })
          )
      )
  );

// Flags of Docker, Compose, npm, Bun and useradd that the hand-written pages
// name on their own.
const OTHER_TOOLS_FLAGS = new Set([
  "--env-file",
  "--filter",
  "--mount",
  "--network",
  "--no-log-init",
  "--prefer-index",
]);

const checkFlags: Check = ({ inlineCode }, { file }) =>
  file.startsWith(GENERATED_RULES_DIR)
    ? []
    : inlineCode.flatMap(({ line, text }) => {
        const [flag = ""] = text.split(/[ =]/u);

        if (!/^--[a-z]/u.test(flag)) {
          return [];
        }

        const isInstallFlag = CLI_COMMANDS.get("install")?.options.some(
          ({ long }) => long === flag
        );

        const command = isInstallFlag === true ? "install " : "";
        const args = text.split(SHELL_END_RE)[0] ?? "";

        return OTHER_TOOLS_FLAGS.has(flag)
          ? []
          : checkArguments(`${command}${args}`).map((problem) => ({
              line,
              text: problem,
            }));
      });

const RULE_KEY_RE = /(?<![\w/.@-])docker-doctor\/(?<name>[a-z][\w-]*)/gu;

const IGNORE_COMMENT_RE =
  /# docker-doctor-ignore(?:-file)? (?<names>(?:(?! -- ).)+)/gu;

const KEBAB_RE = /^[a-z]+(?:-[a-z]+)+$/u;

const RULE_NAMES = allRules.map(({ key }) =>
  key.slice("docker-doctor/".length)
);

const checkRuleIds: Check = (parts) => {
  const lines = [...parts.prose, ...fenceLines(parts)];

  const named = lines.flatMap(({ line, text }) => [
    ...[...text.matchAll(RULE_KEY_RE)].map(({ groups }) => ({
      line,
      name: groups?.name ?? "",
    })),
    ...[...text.matchAll(IGNORE_COMMENT_RE)].flatMap(({ groups }) =>
      (groups?.names ?? "")
        .split(",")
        .map((name) => name.trim())
        .filter((name) => !isPlaceholder(name))
        .map((name) => ({ line, name }))
    ),
  ]);

  // `no-root-users` in prose is a typo of a rule, not some other word.
  const misspelled = parts.inlineCode.flatMap(({ line, text }) =>
    KEBAB_RE.test(text) && closestMatch(text, RULE_NAMES) !== undefined
      ? [{ line, name: text }]
      : []
  );

  return [...named, ...misspelled].flatMap(({ line, name }) =>
    findRuleByName(name) ? [] : [{ line, text: `"${name}" is not a rule` }]
  );
};

const EXIT_CODES = new Set(["0", "1", "2", "130", "143"]);

const EXIT_CODE_RE =
  /\bexit(?:s|ed)?(?: with)?(?: codes?)?(?: is)? `(?<code>\d+)`/giu;

const checkExitCodes: Check = ({ prose }) =>
  prose.flatMap(({ line, text }) =>
    [...text.matchAll(EXIT_CODE_RE)].flatMap(({ groups }) => {
      const code = groups?.code ?? "";

      return EXIT_CODES.has(code)
        ? []
        : [{ line, text: `the CLI never exits ${code}` }];
    })
  );

// Headings as github-slugger names them, which Fumadocs uses.
const slugify = (heading: string): string =>
  heading
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replaceAll(/\s/gu, "-");

const headingSlugs = (text: string): ReadonlySet<string> => {
  const counts = new Map<string, number>();
  const slugs = new Set<string>();

  for (const { text: line } of splitDoc(text).prose) {
    const heading = /^#{1,6} (?<title>.+)$/u.exec(line)?.groups?.title;

    if (heading !== undefined) {
      const slug = slugify(heading);
      const count = counts.get(slug) ?? 0;

      slugs.add(count === 0 ? slug : `${slug}-${count}`);
      counts.set(slug, count + 1);
    }
  }

  return slugs;
};

const listFiles = (dir: string): string[] =>
  readdirSync(path.join(ROOT, dir), { recursive: true }).map((entry) =>
    String(entry).replaceAll("\\", "/")
  );

const staticRoutes = (): string[] => [
  ...listFiles("apps/web/app")
    .filter((file) => /(?:^|\/)(?:page\.tsx|route\.tsx?)$/u.test(file))
    .map((file) =>
      `/${path.posix.dirname(file)}`.replaceAll(/\/(?:\([^)]+\)|\.)/gu, "")
    ),
  ...listFiles("apps/web/public").map((file) => `/${file}`),
];

const ROUTES = new Set(staticRoutes().map((route) => route || "/"));

/** The file behind a page of the docs. */
const pageFile = (route: string): string | undefined => {
  const base = path.posix.join(DOCS_DIR, route.slice("/docs".length));

  return [`${base}.mdx`, path.posix.join(base, "index.mdx")].find((file) =>
    existsSync(path.join(ROOT, file))
  );
};

const checkAnchor = (anchor: string, file: string): string[] =>
  anchor === "" || headingSlugs(readRepoFile(file)).has(anchor)
    ? []
    : [`${file} has no heading #${anchor}`];

const checkRoute = (target: string): string[] => {
  const [address = "", anchor = ""] = target.split("#", 2);
  const route = address.split("?", 1)[0]?.replace(/(?<=.)\/$/u, "") || "/";

  if (!/^\/docs(?:\/|$)/u.test(route)) {
    return ROUTES.has(route) ? [] : [`the site has no page ${route}`];
  }

  const file = pageFile(route);

  return file === undefined
    ? [`the site has no page ${route}`]
    : checkAnchor(anchor, file);
};

const REPO_FILE_RE =
  /^https:\/\/github\.com\/PunGrumpy\/docker-doctor\/(?:blob|raw|tree)\/main\/(?<file>[^#?]+)/u;

const checkTarget = (target: string, { file, text }: Doc): string[] => {
  if (target.startsWith("#")) {
    return headingSlugs(text).has(target.slice(1))
      ? []
      : [`this page has no heading ${target}`];
  }

  if (target.startsWith("/")) {
    return checkRoute(target);
  }

  const repoFile = REPO_FILE_RE.exec(target)?.groups?.file;

  if (repoFile === undefined && /^[a-z]+:/u.test(target)) {
    return [];
  }

  const linked = repoFile ?? path.posix.join(path.posix.dirname(file), target);

  return existsSync(path.join(ROOT, linked))
    ? []
    : [`${linked} does not exist`];
};

const LINK_RE =
  /\]\((?<markdown>[^)\s]+)\)|\b(?:href|src|srcset)="(?<html>[^"]+)"/gu;

const SITE_URL_RE = new RegExp(
  `${RegExp.escape(SITE)}(?<route>/[^\\s"'\`)>\\]]*)?`,
  "gu"
);

const checkLinks: Check = (parts, doc) => [
  ...parts.prose.flatMap(({ line, text }) =>
    [...text.matchAll(LINK_RE)].flatMap(({ groups }) =>
      checkTarget(groups?.markdown ?? groups?.html ?? "", doc).map(
        (problem) => ({ line, text: problem })
      )
    )
  ),
  ...[...parts.prose, ...fenceLines(parts)].flatMap(({ line, text }) =>
    [...text.matchAll(SITE_URL_RE)].flatMap(({ groups }) =>
      checkRoute((groups?.route ?? "/").replace(/[.,]$/u, "")).map(
        (problem) => ({ line, text: problem })
      )
    )
  ),
];

const isObject = (value: unknown): value is object =>
  typeof value === "object" && value !== null;

const isScriptMap = (value: unknown): value is { scripts: object } =>
  isObject(value) && "scripts" in value && isObject(value.scripts);

const scriptNames = (manifest: string): string[] => {
  const parsed: unknown = existsSync(path.join(ROOT, manifest))
    ? JSON.parse(readRepoFile(manifest))
    : {};

  return isScriptMap(parsed) ? Object.keys(parsed.scripts) : [];
};

const checkScripts: Check = (parts, { file }) => {
  const known = new Set([
    ...scriptNames("package.json"),
    ...scriptNames(path.posix.join(path.posix.dirname(file), "package.json")),
  ]);

  return [...fenceLines(parts, COMMAND_LANGS), ...parts.inlineCode].flatMap(
    ({ line, text }) =>
      [...text.matchAll(/\bbun run (?<name>[\w:-]+)/gu)].flatMap(
        ({ groups }) => {
          const name = groups?.name ?? "";

          return known.has(name)
            ? []
            : [{ line, text: `there is no script "${name}"` }];
        }
      )
  );
};

const REPO_PATH_RE =
  /(?<![\w./@-])(?:apps|kits|packages|scripts|skills)\/[\w./-]+/gu;

// Written by a build or by the reader.
const UNTRACKED_PATHS = new Set(["apps/web/.env"]);

const checkPaths: Check = (parts, { file }) =>
  file.startsWith("apps/")
    ? []
    : [...fenceLines(parts, COMMAND_LANGS), ...parts.inlineCode].flatMap(
        ({ line, text }) =>
          [...text.matchAll(REPO_PATH_RE)].flatMap(([name]) =>
            UNTRACKED_PATHS.has(name) || existsSync(path.join(ROOT, name))
              ? []
              : [{ line, text: `${name} does not exist` }]
          )
      );

const CHECKS: readonly Check[] = [
  checkCommands,
  checkFlags,
  checkRuleIds,
  checkExitCodes,
  checkLinks,
  checkScripts,
  checkPaths,
];

/** Every name in the page that the code does not have, as `file:line: why`. */
export const checkDoc = (doc: Doc): string[] => {
  const parts = splitDoc(doc.text);

  return CHECKS.flatMap((check) => check(parts, doc)).map(
    ({ line, text }) => `${doc.file}:${line}: ${text}`
  );
};
