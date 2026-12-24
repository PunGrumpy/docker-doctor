import type { CST, Scalar } from "yaml";
import { isNode, isPair } from "yaml";

import { ParseError } from "../errors";
import type { ComposeText, FileIgnores, IgnoreScope } from "../types/index";
import { findKeys, isText, placeText } from "./compose-text";
import { readDockerfileIgnores } from "./dockerfile-ignores";
import type { YamlText } from "./go-yaml";
import { parseComposeYaml, toYamlText } from "./go-yaml";
import type { IgnoreComment, IgnorePlacement } from "./ignore-comment";
import { parseIgnoreComment, recordIgnore } from "./ignore-comment";
import type { InlineDockerfile } from "./inline-dockerfile";
import { inlineLineShift, readInlineDockerfile } from "./inline-dockerfile";
import { findAliasTargets, nodesOf, resolveNode } from "./yaml-to-js";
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

const readOrNull = (text: string): InlineDockerfile | null => {
  try {
    return readInlineDockerfile(text);
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return null;
    }

    throw error;
  }
};

// The ignore comments inside of one text, at their lines in the Compose file.
const readInlineIgnores = (
  written: string,
  place: ComposeText
): FileIgnores => {
  const dockerfile = readOrNull(written);

  if (dockerfile === null) {
    return { directives: [], warnings: [] };
  }

  const { instructions, text } = dockerfile;
  const { directives, warnings } = readDockerfileIgnores(text, instructions);
  const shift = inlineLineShift(text, place);

  const lineOf = (line: number): number =>
    shift === undefined ? place.line : line + shift;

  // The Compose file goes on around the text.
  const scopeOf = (scope: IgnoreScope): IgnoreScope =>
    scope.kind === "line"
      ? { kind: "line", line: lineOf(scope.line) }
      : {
          first: place.line,
          kind: "lines",
          last: lineOf(place.literalLines ?? 1),
        };

  return {
    directives: directives.map((directive) => ({
      ...directive,
      line: lineOf(directive.line),
      scope: scopeOf(directive.scope),
    })),
    warnings: warnings.map((warning) => ({
      ...warning,
      line: lineOf(warning.line),
    })),
  };
};

const INLINE_KEY = "dockerfile_inline";

const readAllInlineIgnores = (content: string): FileIgnores[] => {
  if (!content.includes(INLINE_KEY)) {
    return [];
  }

  const { documents, lineCounter } = parseComposeYaml(content);
  const keys = findKeys(documents);
  // Services can share one text through an alias.
  const texts = new Set<Scalar<string>>();

  for (const doc of documents) {
    const targets = findAliasTargets(doc);

    for (const node of nodesOf(doc)) {
      if (isPair(node) && isText(node.key) && node.key.value === INLINE_KEY) {
        const text = isNode(node.value)
          ? resolveNode(node.value, targets)
          : undefined;

        if (isText(text)) {
          texts.add(text);
        }
      }
    }
  }

  return [...texts].map((text) =>
    readInlineIgnores(text.value, placeText(text, keys.get(text), lineCounter))
  );
};

/**
 * Reads the ignore comments of one Compose file from its YAML comments, and
 * those of each Dockerfile that it holds.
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

  const all = [ignores, ...readAllInlineIgnores(content)];

  return {
    directives: all.flatMap(({ directives }) => directives),
    warnings: all.flatMap(({ warnings }) => warnings),
  };
};
