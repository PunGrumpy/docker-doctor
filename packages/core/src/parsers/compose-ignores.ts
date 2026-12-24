import type { CST } from "yaml";

import type { FileIgnores } from "../types/index";
import type { YamlText } from "./go-yaml";
import { toYamlText } from "./go-yaml";
import type { IgnoreComment, IgnorePlacement } from "./ignore-comment";
import { parseIgnoreComment, recordIgnore } from "./ignore-comment";
import { parseTokens } from "./yaml-tokens";

interface Branch {
  // Tokens that carry no value, where comments live.
  trivia: CST.SourceToken[];
  children: CST.Token[];
}

const itemBranch = (item: CST.CollectionItem): Branch => ({
  children: [item.key, item.value].filter(
    (child): child is CST.Token => child !== null && child !== undefined
  ),
  trivia: [...item.start, ...(item.sep ?? [])],
});

const mergeBranches = (branches: Branch[]): Branch => ({
  children: branches.flatMap(({ children }) => children),
  trivia: branches.flatMap(({ trivia }) => trivia),
});

const FLOW_SCALAR_TYPES: ReadonlySet<string> = new Set([
  "alias",
  "double-quoted-scalar",
  "scalar",
  "single-quoted-scalar",
]);

const branchOf = (token: CST.Token): Branch => {
  if (token.type === "document") {
    return {
      children: token.value ? [token.value] : [],
      trivia: [...token.start, ...(token.end ?? [])],
    };
  }

  if (token.type === "doc-end" || FLOW_SCALAR_TYPES.has(token.type)) {
    return { children: [], trivia: "end" in token ? (token.end ?? []) : [] };
  }

  if (token.type === "block-scalar") {
    return { children: token.props, trivia: [] };
  }

  if (token.type === "block-map" || token.type === "block-seq") {
    return mergeBranches(token.items.map(itemBranch));
  }

  if (token.type === "flow-collection") {
    const items = mergeBranches(token.items.map(itemBranch));

    return {
      children: items.children,
      trivia: [token.start, ...items.trivia, ...token.end],
    };
  }

  return { children: [], trivia: token.type === "comment" ? [token] : [] };
};

// yaml's CST keeps a comment as its own token and keeps block scalar bodies
// and quoted strings as plain source text, so a `#` inside either is never a
// comment here. The walk uses a stack because a hostile file can nest without
// limit.
const collectComments = (text: string): CST.SourceToken[] => {
  const comments: CST.SourceToken[] = [];
  const pending = [...parseTokens(text)];

  for (let token = pending.pop(); token; token = pending.pop()) {
    const { children, trivia } = branchOf(token);

    for (const trivium of trivia) {
      if (trivium.type === "comment") {
        comments.push(trivium);
      }
    }

    // A loop, not a spread. Spreading hundreds of thousands of children into
    // one call overflows the stack.
    for (const child of children) {
      pending.push(child);
    }
  }

  return comments.toSorted((a, b) => a.offset - b.offset);
};

// What each line of the file holds besides its comments. Some of the line
// breaks Compose knows start no line in an editor, so a comment can have text
// after it here, or another comment beside it.
const linesWithoutComments = (
  { lineCounter, text }: YamlText,
  comments: CST.SourceToken[]
): string[] => {
  let kept = "";
  let end = 0;

  for (const { offset, source } of comments) {
    kept += text.slice(end, offset) + " ".repeat(source.length);
    end = offset + source.length;
  }

  kept += text.slice(end);

  return lineCounter.lineStarts.map((start, index) =>
    kept.slice(start, lineCounter.lineStarts[index + 1]).trim()
  );
};

interface LineMap {
  // The first line below line n that holds content, at index n. The prologue of
  // the file holds none, so a comment above it covers the line below it.
  contentAfter: (number | undefined)[];
  // The first line that holds content, not counting the document prologue.
  firstContent: number;
}

// A line of the document prologue. `---` and the `%YAML` and `%TAG`
// directives sit before the first mapping, like the comments in the top
// block, so they must not end it.
const PROLOGUE_LINE = /^(?:---|%(?:YAML|TAG)[ \t].*)$/u;

const mapContentLines = (lines: string[]): LineMap => {
  const contentAfter: (number | undefined)[] = [];
  let firstContent = lines.length + 1;
  let below: number | undefined;

  for (let line = lines.length; line >= 1; line -= 1) {
    contentAfter[line] = below;

    const text = lines[line - 1] ?? "";

    if (text !== "") {
      below = line;

      if (!PROLOGUE_LINE.test(text)) {
        firstContent = line;
      }
    }
  }

  if (firstContent > lines.length) {
    return { contentAfter: [], firstContent };
  }

  for (let line = 1; line < firstContent; line += 1) {
    contentAfter[line] = firstContent;
  }

  return { contentAfter, firstContent };
};

interface CommentPlace {
  line: number;
  /** The line holds other text. */
  sharesLine: boolean;
}

const placeComment = (
  comment: IgnoreComment,
  { line, sharesLine }: CommentPlace,
  { contentAfter, firstContent }: LineMap
): IgnorePlacement => {
  if (comment.form === "file") {
    return !sharesLine && line < firstContent
      ? { kind: "scope", scope: { kind: "file" } }
      : {
          kind: "refused",
          message:
            "docker-doctor-ignore-file is only honored in the comment block at the top of the file",
        };
  }

  const target = sharesLine ? line : contentAfter[line];

  return target === undefined
    ? {
        kind: "refused",
        message: "no line follows this ignore comment, so it does nothing",
      }
    : { kind: "scope", scope: { kind: "line", line: target } };
};

/**
 * Reads the ignore comments of one Compose file from its YAML comments.
 */
export const readComposeIgnores = (content: string): FileIgnores => {
  const yaml = toYamlText(content);
  const comments = collectComments(yaml.text);
  const lines = linesWithoutComments(yaml, comments);
  const lineMap = mapContentLines(lines);
  const ignores: FileIgnores = { directives: [], warnings: [] };

  for (const { offset, source } of comments) {
    const comment = parseIgnoreComment(source);

    if (comment !== null) {
      const { line } = yaml.lineCounter.linePos(offset);
      const place = { line, sharesLine: lines[line - 1] !== "" };

      recordIgnore(
        ignores,
        comment,
        line,
        placeComment(comment, place, lineMap)
      );
    }
  }

  return ignores;
};
