/** Checks the sample configs and the sample outputs of a page against the CLI. */
import { existsSync } from "node:fs";
import path from "node:path";

import { readConfig, readConfigOrder, scan, scanFixture } from "./cli-facts";
import type { DocParts, Fence, Snippet } from "./docs-text";
import { ROOT, sectionStart } from "./docs-text";

const CONFIG_COMMENT_RE =
  /^(?:#|\/\/) (?:\S*\/)?(?<name>docker-doctor\.config\.\w+)$/u;

const CONFIG_TITLE_RE =
  /title="(?:[^"]*\/)?(?<name>docker-doctor\.config\.\w+)"/u;

const SCHEMA_RE =
  /\$schema"?[=:] ?"?https:\/\/docker-doctor\.vercel\.app\/schema\.json/u;

/** What shows that a fence without a file name is a config, by its language. */
const CONFIG_MARKS: ReadonlyMap<string, RegExp> = new Map([
  ["json", SCHEMA_RE],
  ["ts", /\bdefineConfig\(|\bDockerDoctorConfig\b/u],
  ["yaml", SCHEMA_RE],
]);

const configName = ({ code, info, lang }: Fence): string | undefined => {
  const [firstLine = ""] = code.split("\n", 1);

  const named =
    CONFIG_COMMENT_RE.exec(firstLine.trimEnd()) ?? CONFIG_TITLE_RE.exec(info);

  if (named !== null) {
    return named.groups?.name;
  }

  if (lang === "json" && code.includes('"dockerDoctor":')) {
    return "package.json";
  }

  return CONFIG_MARKS.get(lang)?.test(code) === true
    ? `docker-doctor.config.${lang}`
    : undefined;
};

const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

/** A line such as `...`, where a sample leaves something out. */
const isGap = (line: string): boolean => /^(?:\.{3}|…)/u.test(line);

/** A sample that leaves something out does not load. */
const isExcerpt = (code: string): boolean => linesOf(code).some(isGap);

const checkConfigs = async ({ fences }: DocParts): Promise<Snippet[]> => {
  const problems = await Promise.all(
    fences.map(async (fence) => {
      const name = configName(fence);

      if (name === undefined || isExcerpt(fence.code)) {
        return [];
      }

      const { keys, problem, warnings } = await readConfig(name, fence.code);

      return [
        ...(problem === null ? [] : [problem]),
        ...(problem === null && keys.length === 0
          ? ["this config sets nothing"]
          : []),
        ...warnings,
      ].map((text) => ({ line: fence.line, text }));
    })
  );

  return problems.flat();
};

const CONFIG_WARNING_RE =
  /^Warning: Unknown (?<kind>category|config key|rule) "(?<name>[^"]+)" in \/repo\/docker-doctor\.config\.json\./u;

/** The smallest config that makes the CLI warn about this name, as JSON. */
const configWith = (kind: string, name: string): string => {
  if (kind !== "config key") {
    return JSON.stringify({
      [kind === "rule" ? "rules" : "categories"]: { [name]: "off" },
    });
  }

  let json = "{}";

  for (const key of name.split(".").toReversed()) {
    json = `{${JSON.stringify(key)}:${json}}`;
  }

  return json;
};

const checkConfigWarnings = async ({
  fences,
}: DocParts): Promise<Snippet[]> => {
  const lines = fences.flatMap(({ code, line }) =>
    code.split("\n").map((text, index) => ({ line: line + index, text }))
  );

  const problems = await Promise.all(
    lines.map(async ({ line, text }) => {
      const { kind = "", name = "" } =
        CONFIG_WARNING_RE.exec(text)?.groups ?? {};

      if (name === "") {
        return [];
      }

      const { warnings } = await readConfig(
        "docker-doctor.config.json",
        configWith(kind, name)
      );

      return warnings.includes(text.trim().slice("Warning: ".length))
        ? []
        : [{ line, text: `the CLI prints: ${warnings.join(" ")}` }];
    })
  );

  return problems.flat();
};

const ORDERED_ITEM_RE = /^\s*\d+[.)] /u;

/** The ordered lists that name config files, as the order they are read in. */
const configLists = ({ blocks }: DocParts): Snippet[][] => {
  const lists: Snippet[][] = [];
  let lastLine = 0;

  for (const { line, text } of blocks) {
    const name = ORDERED_ITEM_RE.test(text)
      ? /`(?<name>docker-doctor\.config\.\w+|package\.json)`/u.exec(text)
          ?.groups?.name
      : undefined;

    if (name !== undefined) {
      if (line === lastLine + 1) {
        lists.at(-1)?.push({ line, text: name });
      } else {
        lists.push([{ line, text: name }]);
      }

      lastLine = line;
    }
  }

  return lists.filter((list) => list.length > 2);
};

const checkConfigOrder = async (parts: DocParts): Promise<Snippet[]> => {
  const lists = configLists(parts);

  if (lists.length === 0) {
    return [];
  }

  const order = await readConfigOrder();

  return lists.flatMap((list) =>
    list.map(({ text }) => text).join(",") === order.join(",")
      ? []
      : [
          {
            line: list[0]?.line ?? 0,
            text: `the CLI looks for ${order.join(", ")}`,
          },
        ]
  );
};

const FINDING_RE = /\[docker-doctor\/[\w-]+\]:\d/u;

const SCAN_OUTPUT_RES = [
  FINDING_RE,
  /\bAll \d+ issues?$/mu,
  /› \d+ issues?$/mu,
  /\b\d+ \/ 100 [A-Z]/u,
];

const isScanOutput = ({ code, lang }: Fence): boolean =>
  lang === "text" && SCAN_OUTPUT_RES.some((pattern) => pattern.test(code));

/** The lines of a sample that the output does not have, in the same order. */
const missingLines = (sample: string, output: string): string[] => {
  const printed = linesOf(output);
  let next = 0;

  return linesOf(sample).filter((line) => {
    const found = printed.findIndex(
      (candidate, index) => index >= next && candidate.includes(line)
    );

    next = found === -1 ? next : found + 1;

    return found === -1 && !isGap(line);
  });
};

const FIXTURE_RE = /^packages\/docker-doctor\/test\/fixtures\/[\w-]+$/u;

type Lines = Pick<Snippet, "line">;

/** Whether a part of the page stands in the section of a line, before it. */
const isBefore =
  (parts: DocParts, line: number) =>
  (part: Lines): boolean =>
    part.line > sectionStart(parts, line) && part.line < line;

const dockerfilesBefore = (parts: DocParts, line: number): Fence[] =>
  parts.fences
    .filter(isBefore(parts, line))
    .filter(({ lang }) => lang === "dockerfile");

/**
 * The scan that a sample shows: of the fixture or the Dockerfile that the same
 * section has before it. A sample without one cannot be checked.
 */
const scanBefore = async (
  parts: DocParts,
  { code, line }: Fence
): Promise<string | undefined> => {
  const flags = FINDING_RE.test(code) ? ["--verbose"] : [];

  const fixture = parts.inlineCode
    .filter(isBefore(parts, line))
    .findLast(
      ({ text }) => FIXTURE_RE.test(text) && existsSync(path.join(ROOT, text))
    );

  if (fixture !== undefined) {
    const { stdout } = await scanFixture(fixture.text, flags);

    return stdout;
  }

  const dockerfile = dockerfilesBefore(parts, line).at(-1);

  if (dockerfile === undefined) {
    return undefined;
  }

  const { stdout } = await scan({ Dockerfile: dockerfile.code }, flags);

  return stdout;
};

const checkScanSamples = async (parts: DocParts): Promise<Snippet[]> => {
  const problems = await Promise.all(
    parts.fences.filter(isScanOutput).map(async (fence) => {
      const output = await scanBefore(parts, fence);

      return output === undefined
        ? []
        : missingLines(fence.code, output).map((text) => ({
            line: fence.line,
            text: `the scan does not print "${text}"`,
          }));
    })
  );

  return problems.flat();
};

const SCORE_CHANGE_RE = /\bfrom `(?<from>\d+)` (?:\w+ )?to `(?<to>\d+)`/u;

const readScore = async (
  dockerfile: string,
  hasIgnoreFile: boolean
): Promise<string> => {
  const { stdout } = hasIgnoreFile
    ? await scan({ ".dockerignore": "*.log\n", Dockerfile: dockerfile })
    : await scan({ Dockerfile: dockerfile });

  return /\b(?<score>\d+) \/ 100 /u.exec(stdout)?.groups?.score ?? "no score";
};

/** The score before and after a fix, for a section that shows both files. */
const checkScoreChanges = async (
  parts: DocParts,
  sentences: readonly Snippet[]
): Promise<Snippet[]> => {
  const problems = await Promise.all(
    sentences.map(async ({ line, text }) => {
      const claim = /\bscore\b/iu.test(text)
        ? SCORE_CHANGE_RE.exec(text)?.groups
        : undefined;

      const dockerfiles = dockerfilesBefore(parts, line);
      const [before, after] = dockerfiles.map(({ code }) => code);

      if (
        claim === undefined ||
        before === undefined ||
        after === undefined ||
        dockerfiles.length > 2
      ) {
        return [];
      }

      const addsIgnoreFile = parts.inlineCode
        .filter(isBefore(parts, line))
        .some((code) => code.text === ".dockerignore");

      const [from, to] = await Promise.all([
        readScore(before, false),
        readScore(after, addsIgnoreFile),
      ]);

      return claim.from === from && claim.to === to
        ? []
        : [{ line, text: `the score goes from ${from} to ${to}` }];
    })
  );

  return problems.flat();
};

export const checkSamples = async (
  parts: DocParts,
  sentences: readonly Snippet[]
): Promise<Snippet[]> => {
  const problems = await Promise.all([
    checkConfigOrder(parts),
    checkConfigs(parts),
    checkConfigWarnings(parts),
    checkScanSamples(parts),
    checkScoreChanges(parts, sentences),
  ]);

  return problems.flat();
};
