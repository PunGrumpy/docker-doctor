import { ParseError } from "../errors";
import { hasText } from "../text";
import type { DockerfileDirectives } from "../types/index";
import { trimStartGoSpace } from "./go-space";
import type { ImageRef } from "./image-ref";
import { parseImageRef } from "./image-ref";

// \p{White_Space} is what Go calls a space. Unlike \s it has U+0085 and not
// U+FEFF. Before the `=` BuildKit's regex matches only these four. One blank
// after it is a value.
const DIRECTIVE_RE =
  /^\p{White_Space}*(?<key>[a-zA-Z][a-zA-Z0-9]*)[\t\f\r ]*=(?<value>.+)$/su;

const LEADING_BOM = /^\uFEFF/u;
const DIRECTIVE_KEYS = new Set(["check", "escape", "syntax"]);

export const stripLeadingBom = (content: string): string =>
  content.replace(LEADING_BOM, "");

// BuildKit drops every carriage return that ends a line, as in the `\r\r\n`
// that converting line endings twice leaves.
export const withoutLineEnd = (rawLine: string): string => {
  let end = rawLine.length;

  while (rawLine[end - 1] === "\r") {
    end -= 1;
  }

  return rawLine.slice(0, end);
};

// A parser directive is a `# key=value` comment with a key BuildKit knows. The
// value is empty when only blanks stand there. In `// syntax=image` the prefix
// is `//`.
export const matchParserDirective = (
  line: string,
  prefix = "#"
): { key: string; value: string } | null => {
  if (!line.startsWith(prefix)) {
    return null;
  }

  const groups = DIRECTIVE_RE.exec(line.slice(prefix.length))?.groups;
  const key = groups?.key?.toLowerCase();
  const value = groups?.value?.trim();

  if (key === undefined || value === undefined || !DIRECTIVE_KEYS.has(key)) {
    return null;
  }

  return { key, value };
};

interface ParserDirective {
  key: string;
  value: string;
  line: number;
}

const splitLines = (content: string): string[] =>
  stripLeadingBom(content).split(/\r?\n/u);

// The run of parser directives that starts at `firstIndex`. BuildKit stops
// reading directives at the first line that is not one.
const readDirectiveBlock = (
  lines: string[],
  firstIndex: number,
  prefix = "#"
): ParserDirective[] => {
  const block: ParserDirective[] = [];

  for (const [index, line] of lines.slice(firstIndex).entries()) {
    const directive = matchParserDirective(line, prefix);

    if (directive === null) {
      break;
    }

    block.push({ ...directive, line: index + firstIndex + 1 });
  }

  return block;
};

// Docker's own Dockerfile frontends. Any other may add instructions.
export const DOCKERFILE_FRONTENDS: ReadonlySet<string> = new Set([
  "docker/dockerfile",
  "docker/dockerfile-upstream",
]);

const WHITESPACE_RE = /\s/u;

// BuildKit reads the frontend image up to the first space, and passes the
// rest to the frontend as options.
export const parseFrontendImage = (syntax: string): ImageRef => {
  const [image = ""] = syntax.split(WHITESPACE_RE, 1);

  return parseImageRef(image);
};

export const DEFAULT_ESCAPE = "\\";
const BACKTICK_ESCAPE = "`";

/**
 * The escape directives of a Dockerfile, given its lines without a byte order
 * mark. BuildKit skips a shebang only when it looks for `syntax`: the
 * instruction parser reads `escape` from the first line, so a shebang there
 * ends the directive block. That parser also drops the blanks before a line and
 * every carriage return behind it first. The one for `syntax` drops one
 * carriage return, and a second is a value to it.
 */
export const findEscapeDirectives = (
  lines: readonly string[]
): ParserDirective[] =>
  readDirectiveBlock(
    lines.map((line) => trimStartGoSpace(withoutLineEnd(line))),
    0
  ).filter((directive) => directive.key === "escape");

export const parseDockerfileDirectives = (
  content: string
): DockerfileDirectives => {
  const lines = splitLines(content);
  const skipped = lines[0]?.startsWith("#!") ? 1 : 0;

  // BuildKit looks for `// syntax=` when no `# syntax=` names a frontend.
  const syntax = ["#", "//"]
    .flatMap((prefix) => readDirectiveBlock(lines, skipped, prefix))
    .find((directive) => directive.key === "syntax");

  const directives: DockerfileDirectives = {};

  if (hasText(syntax?.value)) {
    directives.syntax = { line: syntax.line, value: syntax.value };
  }

  const [first] = findEscapeDirectives(lines);

  if (first?.value === BACKTICK_ESCAPE) {
    directives.escape = first.value;
  }

  return directives;
};

// BuildKit accepts one escape directive, set to a backslash or a backtick,
// and rejects any other Dockerfile, so this does too.
export const getEscapeCharacter = (content: string, file: string): string => {
  const [first, repeated] = findEscapeDirectives(splitLines(content));

  if (repeated !== undefined) {
    throw new ParseError({
      file,
      message: `Repeated escape directive on line ${repeated.line}: a Dockerfile can set escape only once. BuildKit rejects this Dockerfile too.`,
    });
  }

  if (first === undefined) {
    return DEFAULT_ESCAPE;
  }

  if (first.value !== DEFAULT_ESCAPE && first.value !== BACKTICK_ESCAPE) {
    throw new ParseError({
      file,
      message: `Invalid escape directive on line ${first.line}: the value is not a backslash or a backtick. BuildKit rejects this Dockerfile too.`,
    });
  }

  return first.value;
};
