/**
 * Scans READMEs, hand-written docs pages, and web components for hand-typed
 * rule counts (total, Dockerfile, and Compose) and fails when any statement
 * disagrees with the rules registered in `@docker-doctor/core`. Run it with:
 *
 *   bun run check:rule-count
 *
 * CI's Format job and the pre-commit hook run it automatically. New pages
 * stating a rule count are picked up without manual registration.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  allComposeRules,
  allDockerfileRules,
  allRules,
} from "../packages/core/src/rules/index";

const ROOT = path.resolve(import.meta.dirname, "..");

const GENERATED_RULES_DIR = "apps/web/content/docs/reference/rules";

const REQUIRED_SURFACES = [
  "README.md",
  "packages/docker-doctor/README.md",
  "apps/web/content/docs/index.mdx",
  "apps/web/content/docs/guides/comparison.mdx",
  "apps/web/components/architecture-diagram.tsx",
] as const;

// Third-party tool rule counts mentioned for comparison, never docker-doctor's.
const EXTERNAL_TOOL_MENTIONS: ReadonlyMap<string, readonly RegExp[]> = new Map([
  [
    "apps/web/content/docs/guides/comparison.mdx",
    [/\[Dockadvisor\]\([^)]+\)[^\n]*more than 60 rules/u],
  ],
]);

export interface RuleCounts {
  readonly compose: number;
  readonly dockerfile: number;
  readonly total: number;
}

export const CURRENT_RULE_COUNTS: RuleCounts = {
  compose: allComposeRules.length,
  dockerfile: allDockerfileRules.length,
  total: allRules.length,
};

const WORD_NUMBERS: ReadonlyMap<string, number> = new Map([
  ["one", 1],
  ["two", 2],
  ["three", 3],
  ["four", 4],
  ["five", 5],
  ["six", 6],
  ["seven", 7],
  ["eight", 8],
  ["nine", 9],
  ["ten", 10],
  ["eleven", 11],
  ["twelve", 12],
  ["thirteen", 13],
  ["fourteen", 14],
  ["fifteen", 15],
  ["sixteen", 16],
  ["seventeen", 17],
  ["eighteen", 18],
  ["nineteen", 19],
  ["twenty", 20],
  ["thirty", 30],
  ["forty", 40],
  ["fifty", 50],
  ["sixty", 60],
  ["seventy", 70],
  ["eighty", 80],
  ["ninety", 90],
]);

export const parseNumberWord = (word: string): number | undefined => {
  const normalized = word.toLowerCase();
  const direct = WORD_NUMBERS.get(normalized);

  if (direct !== undefined) {
    return direct;
  }

  const parts = normalized.split("-");

  if (parts.length !== 2) {
    return undefined;
  }

  const [tensWord, onesWord] = parts;
  const tens = tensWord === undefined ? undefined : WORD_NUMBERS.get(tensWord);
  const ones = onesWord === undefined ? undefined : WORD_NUMBERS.get(onesWord);

  if (tens === undefined || ones === undefined || tens < 20 || ones >= 10) {
    return undefined;
  }

  return tens + ones;
};

type CountKind = "total" | "Dockerfile" | "Compose";

interface CountPattern {
  readonly kind: CountKind;
  readonly parse: (raw: string) => number | undefined;
  readonly pattern: RegExp;
}

const COUNT_PATTERNS: readonly CountPattern[] = [
  {
    kind: "Dockerfile",
    parse: Number,
    pattern: /(?<!\d)(?<count>\d+) Dockerfile rules\b/gu,
  },
  {
    kind: "Compose",
    parse: Number,
    pattern: /(?<!\d)(?<count>\d+) Compose rules\b/gu,
  },
  {
    kind: "total",
    parse: Number,
    pattern: /(?<!\d)(?<count>\d+) (?:built-in )?rules\b/gu,
  },
  {
    kind: "Compose",
    parse: parseNumberWord,
    pattern:
      /\b(?<count>[A-Za-z]+(?:-[A-Za-z]+)?) of the \d+ rules check Compose\b/gu,
  },
  {
    kind: "Dockerfile",
    parse: parseNumberWord,
    pattern:
      /\b(?<count>[A-Za-z]+(?:-[A-Za-z]+)?) of the \d+ rules check Dockerfiles?\b/gu,
  },
];

const expectedForKind = (kind: CountKind, counts: RuleCounts): number => {
  switch (kind) {
    case "Compose": {
      return counts.compose;
    }

    case "Dockerfile": {
      return counts.dockerfile;
    }

    case "total": {
      return counts.total;
    }

    default: {
      const exhaustive: never = kind;

      throw new Error(`Unhandled rule count kind: ${String(exhaustive)}`);
    }
  }
};

const isExternalMention = (file: string, line: string): boolean => {
  const allowlist = EXTERNAL_TOOL_MENTIONS.get(file);

  return allowlist !== undefined && allowlist.some((re) => re.test(line));
};

const FENCE_RE = /^\s*```/u;

export interface FileCheckResult {
  readonly matches: number;
  readonly problems: string[];
}

export interface RepoCheckResult extends FileCheckResult {
  readonly checkedFiles: number;
}

const checkLine = (
  file: string,
  lineNumber: number,
  line: string,
  counts: RuleCounts
): FileCheckResult => {
  const problems: string[] = [];
  let matches = 0;

  for (const { kind, parse, pattern } of COUNT_PATTERNS) {
    const expected = expectedForKind(kind, counts);
    const label = kind === "total" ? "rules" : `${kind} rules`;

    for (const match of line.matchAll(pattern)) {
      const raw = match.groups?.count;
      const stated = raw === undefined ? undefined : parse(raw);

      if (stated !== undefined) {
        matches += 1;

        if (stated !== expected) {
          problems.push(
            `${file}:${lineNumber}: says ${raw} ${label}, but the CLI registers ${expected}. Update the count to ${expected}.`
          );
        }
      }
    }
  }

  return { matches, problems };
};

export const checkFileText = (
  file: string,
  text: string,
  counts: RuleCounts = CURRENT_RULE_COUNTS
): FileCheckResult => {
  const problems: string[] = [];
  const lines = text.split(/\r?\n/u);
  let matches = 0;
  let inFence = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";

    if (FENCE_RE.test(line)) {
      inFence = !inFence;
    } else if (!inFence && !isExternalMention(file, line)) {
      const result = checkLine(file, index + 1, line, counts);
      matches += result.matches;
      problems.push(...result.problems);
    }
  }

  return { matches, problems };
};

const walkFiles = (
  dir: string,
  extensions: ReadonlySet<string>,
  skipDir?: string
): string[] => {
  const results: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const relative = path.relative(ROOT, full).replaceAll("\\", "/");

    if (entry.isDirectory()) {
      if (relative !== skipDir) {
        results.push(...walkFiles(full, extensions, skipDir));
      }
    } else if (extensions.has(path.extname(entry.name))) {
      results.push(relative);
    }
  }

  return results;
};

export const collectSurfaceFiles = (): string[] => [
  "README.md",
  "packages/docker-doctor/README.md",
  "kits/docker-doctor/README.md",
  ...walkFiles(
    path.join(ROOT, "apps/web/content/docs"),
    new Set([".md", ".mdx"]),
    GENERATED_RULES_DIR
  ),
  ...walkFiles(
    path.join(ROOT, "apps/web/components"),
    new Set([".ts", ".tsx"])
  ),
];

export const checkRepositoryRuleCounts = (
  counts: RuleCounts = CURRENT_RULE_COUNTS
): RepoCheckResult => {
  const files = collectSurfaceFiles();
  const problems: string[] = [];
  const matchesByFile = new Map<string, number>();
  let totalMatches = 0;

  for (const file of files) {
    const text = readFileSync(path.join(ROOT, file), "utf-8");
    const result = checkFileText(file, text, counts);
    matchesByFile.set(file, result.matches);
    totalMatches += result.matches;
    problems.push(...result.problems);
  }

  for (const required of REQUIRED_SURFACES) {
    if ((matchesByFile.get(required) ?? 0) === 0) {
      problems.push(
        `${required}: expected at least one rule-count statement, found none; update REQUIRED_SURFACES or the page`
      );
    }
  }

  return { checkedFiles: files.length, matches: totalMatches, problems };
};

if (import.meta.main) {
  const { checkedFiles, matches, problems } = checkRepositoryRuleCounts();

  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }

  console.log(
    `${CURRENT_RULE_COUNTS.total} rules (${CURRENT_RULE_COUNTS.dockerfile} Dockerfile, ${CURRENT_RULE_COUNTS.compose} Compose), and all ${matches} documented counts across ${checkedFiles} files match.`
  );
}
