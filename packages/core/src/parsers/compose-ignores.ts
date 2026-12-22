import type { CST } from "yaml";
import { Parser } from "yaml";

import type { FileIgnores } from "../types/index";
import type { YamlText } from "./go-yaml";
import { toYamlText } from "./go-yaml";
import type { IgnoreComment, IgnorePlacement } from "./ignore-comment";
import { parseIgnoreComment, recordIgnore } from "./ignore-comment";

const LINE_BREAK = /\r?\n/u;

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
  const pending = [...new Parser().parse(text)];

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

interface LocatedComment {
  line: number;
  source: string;
  // True when the line holds other text. It can follow the comment, as only
  // some of the line breaks Compose knows start a line in an editor.
  sharesLine: boolean;
}

const locateComments = ({ lineCounter, text }: YamlText): LocatedComment[] =>
  collectComments(text).map(({ offset, source }) => {
    const { line } = lineCounter.linePos(offset);
    const lineStart = lineCounter.lineStarts[line - 1] ?? 0;
    const before = text.slice(lineStart, offset);

    const after = text.slice(
      offset + source.length,
      lineCounter.lineStarts[line]
    );

    return {
      line,
      sharesLine: before.trim() !== "" || after.trim() !== "",
      source,
    };
  });

interface LineMap {
  // The first line below line n that holds content, at index n.
  contentAfter: (number | undefined)[];
  // The first line that holds content, not counting the document prologue.
  firstContent: number;
}

// A line of the document prologue. `---` and the `%YAML` and `%TAG`
// directives sit before the first mapping, like the comments in the top
// block, so they must not end it.
const PROLOGUE_LINE = /^(?:---(?:[ \t]+#.*)?|%(?:YAML|TAG)[ \t].*)$/u;

const mapContentLines = (
  lines: string[],
  commentOnlyLines: Set<number>
): LineMap => {
  const contentAfter: (number | undefined)[] = [];
  let firstContent = lines.length + 1;
  let below: number | undefined;

  for (let line = lines.length; line >= 1; line -= 1) {
    contentAfter[line] = below;

    const text = (lines[line - 1] ?? "").trim();

    if (text !== "" && !commentOnlyLines.has(line)) {
      below = line;

      if (!PROLOGUE_LINE.test(text)) {
        firstContent = line;
      }
    }
  }

  return { contentAfter, firstContent };
};

const placeComment = (
  comment: IgnoreComment,
  { line, sharesLine }: LocatedComment,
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
  const located = locateComments(toYamlText(content));
  const commentOnlyLines = new Set<number>();

  for (const { line, sharesLine } of located) {
    if (!sharesLine) {
      commentOnlyLines.add(line);
    }
  }

  const lineMap = mapContentLines(content.split(LINE_BREAK), commentOnlyLines);
  const ignores: FileIgnores = { directives: [], warnings: [] };

  for (const site of located) {
    const comment = parseIgnoreComment(site.source);

    if (comment !== null) {
      recordIgnore(
        ignores,
        comment,
        site.line,
        placeComment(comment, site, lineMap)
      );
    }
  }

  return ignores;
};
