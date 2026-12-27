/** Reads the documentation files as text: fences, prose, inline code, links. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const DOCS_DIR = "apps/web/content/docs";
export const GENERATED_RULES_DIR = `${DOCS_DIR}/reference/rules`;

export interface Doc {
  readonly file: string;
  readonly text: string;
}

export interface Fence {
  readonly code: string;
  readonly lang: string;
  /** The line of the first line of code. */
  readonly line: number;
}

export interface Snippet {
  readonly line: number;
  readonly text: string;
}

export interface DocParts {
  readonly fences: readonly Fence[];
  readonly inlineCode: readonly Snippet[];
  /** Every line outside a fence. */
  readonly prose: readonly Snippet[];
}

const FENCE_RE = /^\s*```(?<lang>\w*)/u;
const INLINE_CODE_RE = /`(?<code>[^`\n]+)`/gu;

export const readRepoFile = (file: string): string =>
  readFileSync(path.join(ROOT, file), "utf-8");

export const splitDoc = (text: string): DocParts => {
  const fences: Fence[] = [];
  const prose: Snippet[] = [];
  let open: { lang: string; line: number; lines: string[] } | null = null;

  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    const lang = FENCE_RE.exec(line)?.groups?.lang;

    if (open !== null && lang !== undefined) {
      fences.push({ ...open, code: open.lines.join("\n") });
      open = null;
    } else if (open !== null) {
      open.lines.push(line);
    } else if (lang === undefined) {
      prose.push({ line: index + 1, text: line });
    } else {
      open = { lang, line: index + 2, lines: [] };
    }
  }

  const inlineCode = prose.flatMap(({ line, text: content }) =>
    [...content.matchAll(INLINE_CODE_RE)].map(({ groups }) => ({
      line,
      // A table cell writes `|` as `\|`.
      text: (groups?.code ?? "").replaceAll(String.raw`\|`, "|"),
    }))
  );

  return { fences, inlineCode, prose };
};

const HAND_WRITTEN = [
  "README.md",
  "SECURITY_MODEL.md",
  ".github/CONTRIBUTING.md",
  ".github/ISSUE_TEMPLATE/bug_report.md",
  ".github/ISSUE_TEMPLATE/feature_request.md",
  ".github/pull_request_template.md",
  "kits/docker-doctor/README.md",
  "packages/docker-doctor/README.md",
  "packages/videos/README.md",
];

export const readDocs = (): Doc[] => {
  const pages = readdirSync(path.join(ROOT, DOCS_DIR), { recursive: true })
    .map((entry) => `${DOCS_DIR}/${String(entry).replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".mdx"))
    .toSorted();

  return [...HAND_WRITTEN, ...pages].map((file) => ({
    file,
    text: readRepoFile(file),
  }));
};

/** The text from a heading to the next one of the same or a higher level. */
export const section = (text: string, heading: string): string => {
  const lines = text.split("\n");
  const start = lines.indexOf(heading);

  if (start === -1) {
    throw new Error(`No heading "${heading}"`);
  }

  const level = heading.indexOf(" ");
  let inFence = false;

  const length = lines.slice(start + 1).findIndex((line) => {
    inFence = FENCE_RE.test(line) ? !inFence : inFence;

    const depth = /^(?<marks>#+) /u.exec(line)?.groups?.marks?.length;

    return !inFence && depth !== undefined && depth <= level;
  });

  return lines
    .slice(start + 1, length === -1 ? undefined : start + 1 + length)
    .join("\n");
};

/** The cells of each table row below the header, with the backticks removed. */
export const tableRows = (text: string): string[][] =>
  text
    .split("\n")
    .filter((line) => line.startsWith("| "))
    .map((line) =>
      line
        .split(/(?<!\\)\|/u)
        .slice(1, -1)
        .map((cell) => cell.trim().replaceAll("`", ""))
    )
    .filter(
      (_, index, rows) =>
        // The header, and the dashes under it.
        !/^:?-+:?$/u.test(rows[index]?.[0] ?? "") &&
        !/^:?-+:?$/u.test(rows[index + 1]?.[0] ?? "")
    );
