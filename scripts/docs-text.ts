/** Reads the documentation files as text: fences, prose, tables, inline code. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const DOCS_DIR = "apps/web/content/docs";
export const GENERATED_RULES_DIR = `${DOCS_DIR}/reference/rules`;

export interface Doc {
  readonly file: string;
  readonly text: string;
}

export interface Snippet {
  readonly line: number;
  readonly text: string;
}

export interface Fence {
  readonly code: string;
  /** What stands behind the language, such as `title="compose.yaml"`. */
  readonly info: string;
  readonly lang: string;
  /** The line of the first line of code. */
  readonly line: number;
}

export interface Row {
  readonly cells: readonly string[];
  readonly line: number;
}

export interface Table {
  readonly header: readonly string[];
  readonly rows: readonly Row[];
}

export interface DocParts {
  /** The paragraphs, list items, headings and table cells. */
  readonly blocks: readonly Snippet[];
  readonly fences: readonly Fence[];
  readonly headings: readonly Snippet[];
  readonly inlineCode: readonly Snippet[];
  readonly tables: readonly Table[];
}

const FENCE_RE =
  /^(?<indent>[ \t]*)(?<marks>`{3,}|~{3,})(?<info>[^`~][^`]*)?$/u;

const HEADING_RE = /^#{1,6} (?<title>.+)$/u;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)]) /u;
const TABLE_ROW_RE = /^\s*\|/u;

const INLINE_CODE_RE =
  /(?<!`)(?<ticks>`+)(?!`)(?<code>.+?)(?<!`)\k<ticks>(?!`)/gsu;

export const readRepoFile = (file: string): string =>
  readFileSync(path.join(ROOT, file), "utf-8");

const withoutIndent = (line: string, indent: string): string =>
  line.startsWith(indent) ? line.slice(indent.length) : line.trimStart();

interface OpenFence {
  readonly indent: string;
  readonly info: string;
  readonly line: number;
  readonly lines: string[];
  readonly marks: string;
}

const closeFence = ({ info, line, lines }: OpenFence): Fence => {
  const [lang = ""] = info.trim().split(/[\s{]/u, 1);

  return {
    code: lines.join("\n"),
    info: info.trim().slice(lang.length).trim(),
    lang,
    line,
  };
};

interface SplitText {
  readonly fences: Fence[];
  readonly outside: Snippet[];
}

const splitFences = (text: string): SplitText => {
  const fences: Fence[] = [];
  const outside: Snippet[] = [];
  let open: OpenFence | null = null;

  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    const { indent = "", info = "", marks } = FENCE_RE.exec(line)?.groups ?? {};

    if (open !== null) {
      if (marks?.startsWith(open.marks) && info.trim() === "") {
        fences.push(closeFence(open));
        open = null;
      } else {
        open.lines.push(withoutIndent(line, open.indent));
      }
    } else if (marks === undefined) {
      outside.push({ line: index + 1, text: line });
    } else {
      open = { indent, info, line: index + 2, lines: [], marks };
    }
  }

  return { fences, outside };
};

const splitCells = (line: string): string[] =>
  line
    .trim()
    .split(/(?<!\\)\|/u)
    .slice(1, -1)
    .map((cell) => cell.trim().replaceAll(String.raw`\|`, "|"));

const isRule = (line: string): boolean =>
  splitCells(line).every((cell) => /^:?-+:?$/u.test(cell));

const toTable = (lines: readonly Snippet[]): Table[] => {
  const [header, rule, ...rows] = lines;

  return header === undefined || rule === undefined || !isRule(rule.text)
    ? []
    : [
        {
          header: splitCells(header.text),
          rows: rows.map(({ line, text }) => ({
            cells: splitCells(text),
            line,
          })),
        },
      ];
};

type LineKind = "blank" | "heading" | "table" | "text";

const kindOf = (line: string): LineKind => {
  if (line.trim() === "") {
    return "blank";
  }

  if (HEADING_RE.test(line)) {
    return "heading";
  }

  return TABLE_ROW_RE.test(line) ? "table" : "text";
};

interface Group {
  readonly kind: LineKind;
  readonly lines: Snippet[];
}

/** Puts the lines of one paragraph, list item or table together. */
const groupLines = (outside: readonly Snippet[]): Group[] => {
  const groups: Group[] = [];

  for (const snippet of outside) {
    const kind = kindOf(snippet.text);
    const last = groups.at(-1);

    const continues =
      last?.kind === kind &&
      kind !== "heading" &&
      last.lines.at(-1)?.line === snippet.line - 1 &&
      !LIST_ITEM_RE.test(snippet.text);

    if (continues) {
      last.lines.push(snippet);
    } else {
      groups.push({ kind, lines: [snippet] });
    }
  }

  return groups.filter(({ kind }) => kind !== "blank");
};

const joinLines = ({ lines }: Group): Snippet => ({
  line: lines[0]?.line ?? 0,
  text: lines.map(({ text }) => text).join("\n"),
});

const inlineCodeOf = ({ line, text }: Snippet): Snippet[] =>
  [...text.matchAll(INLINE_CODE_RE)].map(({ groups, index }) => ({
    line: line + text.slice(0, index).split("\n").length - 1,
    text: (groups?.code ?? "").trim().replaceAll(/\s+/gu, " "),
  }));

export const splitDoc = (text: string): DocParts => {
  const { fences, outside } = splitFences(text);
  const groups = groupLines(outside);

  const tables = groups
    .filter(({ kind }) => kind === "table")
    .flatMap(({ lines }) => toTable(lines));

  const cells = tables.flatMap(({ rows }) =>
    rows.flatMap(({ cells: texts, line }) =>
      texts.map((cell) => ({ line, text: cell }))
    )
  );

  const blocks = [
    ...groups.filter(({ kind }) => kind !== "table").map(joinLines),
    ...cells,
  ];

  return {
    blocks,
    fences,
    headings: groups
      .filter(({ kind }) => kind === "heading")
      .map(joinLines)
      .map(({ line, text: heading }) => ({
        line,
        text: HEADING_RE.exec(heading)?.groups?.title ?? "",
      })),
    inlineCode: blocks.flatMap(inlineCodeOf),
    tables,
  };
};

/** The text with every inline code blanked, at the same length. */
export const maskCode = (text: string): string =>
  text.replaceAll(INLINE_CODE_RE, (code) => "_".repeat(code.length));

/** The sentences of a block. A period inside inline code ends none. */
export const sentencesOf = (text: string): string[] => {
  const flat = text.replaceAll("\n", " ");
  const ends = [...maskCode(flat).matchAll(/[.!?](?=\s)/gu)];

  return [0, ...ends.map(({ index }) => index + 1)].flatMap(
    (start, index, starts) => {
      const sentence = flat.slice(start, starts[index + 1]).trim();

      return sentence === "" ? [] : [sentence];
    }
  );
};

/** The line of the heading that a line stands under. */
export const sectionStart = ({ headings }: DocParts, line: number): number =>
  headings.findLast((heading) => heading.line <= line)?.line ?? 0;

export const withoutTicks = (text: string): string =>
  text.replaceAll("`", "").trim();

export const column = ({ header }: Table, title: RegExp): number =>
  header.findIndex((cell) => title.test(cell));

export const plainCell = ({ cells }: Row, index: number): string =>
  withoutTicks(cells[index] ?? "");

/** The problems of `text`, one for each match that `why` objects to. */
export const objectTo = (
  { line, text }: Snippet,
  pattern: RegExp,
  why: (groups: Record<string, string>) => string | undefined
): Snippet[] =>
  [...text.matchAll(pattern)].flatMap(({ groups }) => {
    const problem = why(groups ?? {});

    return problem === undefined ? [] : [{ line, text: problem }];
  });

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
