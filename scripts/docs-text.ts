/** Reads the documentation files as text: fences, tables, headings and the rest. */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const DOCS_DIR = "apps/web/content/docs";

export interface Doc {
  readonly file: string;
  readonly text: string;
}

export interface Snippet {
  readonly line: number;
  readonly text: string;
}

export interface Fence extends Snippet {
  readonly lang: string;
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
  /** The headings, paragraphs, list items and table rows. */
  readonly blocks: readonly Snippet[];
  readonly fences: readonly Fence[];
  readonly headings: readonly string[];
  readonly tables: readonly Table[];
}

const FENCE_RE =
  /^(?<indent>[ \t]*)(?<marks>`{3,}|~{3,})(?<info>[^`~][^`]*)?$/u;

const HEADING_RE = /^\s*#{1,6} +(?<title>\S.*)$/u;
const UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/u;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)]) /u;
const TABLE_ROW_RE = /^\s*\|/u;

const INLINE_CODE_RE =
  /(?<!`)(?<ticks>`+)(?!`)(?<code>.+?)(?<!`)\k<ticks>(?!`)/gsu;

const FRONT_MATTER_RE = /^---\r?\n.*?\n---(?=\r?\n|$)/su;

const COMMENT_ENDS: ReadonlyMap<string, string> = new Map([
  ["<!--", "-->"],
  ["{/*", "*/}"],
]);

export const readRepoFile = (file: string): string =>
  readFileSync(path.join(ROOT, file), "utf-8");

/** The text with every inline code blanked, at the same length. */
export const maskCode = (text: string): string =>
  text.replaceAll(INLINE_CODE_RE, (code) => code.replaceAll(/[^\n]/gu, "0"));

/** The texts between backticks. */
export const inlineCode = (text: string): string[] =>
  [...text.matchAll(INLINE_CODE_RE)].map(({ groups }) =>
    (groups?.code ?? "").trim()
  );

export interface Match {
  readonly groups: Readonly<Record<string, string>>;
  readonly line: number;
}

/** The matches of a pattern, each with its own line. */
export const matchesIn = (
  { line, text }: Snippet,
  pattern: RegExp
): Match[] => {
  const matches: Match[] = [];
  let ownLine = line;
  let start = 0;

  for (const { groups, index } of text.matchAll(pattern)) {
    ownLine += text.slice(start, index).split("\n").length - 1;
    start = index;
    matches.push({ groups: groups ?? {}, line: ownLine });
  }

  return matches;
};

interface OpenFence extends Fence {
  readonly indent: string;
  readonly marks: string;
}

interface SplitText {
  readonly fences: readonly Fence[];
  readonly outside: readonly Snippet[];
}

interface UncommentedLine {
  /** What closes the comment that the line leaves open. */
  readonly end: string;
  readonly text: string;
}

/** Drops the comments of a line. `openEnd` closes the one it starts in. */
const withoutComments = (line: string, openEnd: string): UncommentedLine => {
  let text = "";
  let rest = line;
  let end = openEnd;

  for (;;) {
    if (end !== "") {
      const stop = rest.indexOf(end);

      if (stop === -1) {
        return { end, text };
      }

      rest = rest.slice(stop + end.length);
      end = "";
    }

    const start = /<!--|\{\/\*/u.exec(maskCode(rest));

    if (start === null) {
      return { end, text: text + rest };
    }

    text += rest.slice(0, start.index);
    rest = rest.slice(start.index + start[0].length);
    end = COMMENT_ENDS.get(start[0]) ?? "";
  }
};

const splitFences = (doc: string): SplitText => {
  const fences: Fence[] = [];
  const outside: Snippet[] = [];
  const code: string[] = [];
  let open: OpenFence | null = null;
  let commentEnd = "";

  for (const [index, line] of doc.split(/\r?\n/u).entries()) {
    const { indent = "", info = "", marks } = FENCE_RE.exec(line)?.groups ?? {};

    if (open !== null) {
      if (marks?.startsWith(open.marks) && info.trim() === "") {
        fences.push({
          lang: open.lang,
          line: open.line,
          text: code.splice(0).join("\n"),
        });
        open = null;
      } else {
        code.push(
          line.startsWith(open.indent)
            ? line.slice(open.indent.length)
            : line.trimStart()
        );
      }
    } else if (marks !== undefined && commentEnd === "") {
      const [lang = ""] = info.trim().split(/[\s{]/u, 1);
      open = { indent, lang, line: index + 2, marks, text: "" };
    } else {
      const { end, text } = withoutComments(line, commentEnd);
      commentEnd = end;
      outside.push({ line: index + 1, text });
    }
  }

  return { fences, outside };
};

/** Puts the lines of one paragraph or list item together. */
const groupLines = (outside: readonly Snippet[]): Snippet[] => {
  const blocks: Snippet[] = [];
  let continues = false;

  for (const { line, text } of outside) {
    const standsAlone = HEADING_RE.test(text) || TABLE_ROW_RE.test(text);
    const last = blocks.at(-1);

    if (text.trim() === "") {
      continues = false;
    } else if (
      continues &&
      last !== undefined &&
      !standsAlone &&
      !LIST_ITEM_RE.test(text)
    ) {
      blocks.splice(-1, 1, { line: last.line, text: `${last.text}\n${text}` });
    } else {
      blocks.push({ line, text });
      continues = !standsAlone;
    }
  }

  return blocks;
};

const splitCells = (line: string): string[] =>
  line
    .trim()
    .replace(/(?<!\\)\|$/u, "")
    .split(/(?<!\\)\|/u)
    .slice(1)
    .map((cell) => cell.trim().replaceAll(String.raw`\|`, "|"));

const findTables = (blocks: readonly Snippet[]): Table[] => {
  const rows = blocks.filter(({ text }) => TABLE_ROW_RE.test(text));

  const starts = rows.flatMap(({ line }, index) =>
    rows[index - 1]?.line === line - 1 ? [] : [index]
  );

  return starts.flatMap((start, index) => {
    const [header, rule, ...body] = rows
      .slice(start, starts[index + 1])
      .map(({ line, text }) => ({ cells: splitCells(text), line }));

    return header !== undefined &&
      rule?.cells.every((cell) => /^:?-+:?$/u.test(cell))
      ? [{ header: header.cells, rows: body }]
      : [];
  });
};

const titleOf = (block: string): string | undefined => {
  const lines = block.split("\n");

  const isUnderlined =
    lines.length > 1 && UNDERLINE_RE.test(lines.at(-1) ?? "");

  return isUnderlined
    ? lines.slice(0, -1).join("\n")
    : HEADING_RE.exec(block)?.groups?.title?.replace(/(?<! ) +#+ *$/u, "");
};

export const splitDoc = (doc: string): DocParts => {
  // Empty lines take its place, so the lines keep their numbers.
  const page = doc.replace(FRONT_MATTER_RE, (text) =>
    text.replaceAll(/[^\n]/gu, "")
  );

  const { fences, outside } = splitFences(page);
  const blocks = groupLines(outside);

  return {
    blocks,
    fences,
    headings: blocks.flatMap(({ text }) => {
      const title = titleOf(text);

      return title === undefined ? [] : [title];
    }),
    tables: findTables(blocks),
  };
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
