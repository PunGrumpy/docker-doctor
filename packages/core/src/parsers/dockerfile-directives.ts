import { hasText } from "../text";
import type { DockerfileDirectives } from "../types/index";

const DIRECTIVE_RE = /^#\s*(?<key>[a-zA-Z][a-zA-Z0-9]*)\s*=(?<value>.*)$/u;
const LEADING_BOM = /^\uFEFF/u;
const DIRECTIVE_KEYS = new Set(["check", "escape", "syntax"]);

export const stripLeadingBom = (content: string): string =>
  content.replace(LEADING_BOM, "");

// A parser directive is a `# key=value` comment with a key BuildKit knows.
export const matchParserDirective = (
  line: string
): { key: string; value: string } | null => {
  const groups = DIRECTIVE_RE.exec(line)?.groups;
  const key = groups?.key?.toLowerCase();
  const value = groups?.value?.trim();

  if (key === undefined || !hasText(value) || !DIRECTIVE_KEYS.has(key)) {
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
  firstIndex: number
): ParserDirective[] => {
  const block: ParserDirective[] = [];

  for (const [index, line] of lines.slice(firstIndex).entries()) {
    const directive = matchParserDirective(line);

    if (directive === null) {
      break;
    }

    block.push({ ...directive, line: index + firstIndex + 1 });
  }

  return block;
};

export const parseDockerfileDirectives = (
  content: string
): DockerfileDirectives => {
  const lines = splitLines(content);
  const skipped = lines[0]?.startsWith("#!") ? 1 : 0;

  const syntax = readDirectiveBlock(lines, skipped).find(
    (directive) => directive.key === "syntax"
  );

  return syntax === undefined
    ? {}
    : { syntax: { line: syntax.line, value: syntax.value } };
};

const DEFAULT_ESCAPE = "\\";
const BACKTICK_ESCAPE = "`";

// BuildKit accepts only a backslash or a backtick and rejects anything else,
// so any other value falls back to the default rather than guessing. It skips
// a shebang only when it looks for `syntax`: the instruction parser reads
// `escape` from the first line, so a shebang there ends the directive block.
export const getEscapeCharacter = (content: string): string => {
  const escapeDirective = readDirectiveBlock(splitLines(content), 0).find(
    (directive) => directive.key === "escape"
  );

  return escapeDirective?.value === BACKTICK_ESCAPE
    ? BACKTICK_ESCAPE
    : DEFAULT_ESCAPE;
};
