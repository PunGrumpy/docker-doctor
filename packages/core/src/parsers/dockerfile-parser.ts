import { ParseError } from "../errors";
import { hasText } from "../text";
import type { DockerfileInstruction } from "../types/index";
import {
  DOCKERFILE_FRONTENDS,
  getEscapeCharacter,
  parseDockerfileDirectives,
  parseFrontendImage,
} from "./dockerfile-directives";
import { maskQuotedText } from "./shell-quotes";

const DOCKERFILE_KEYWORDS = new Set([
  "ADD",
  "ARG",
  "CMD",
  "COPY",
  "ENTRYPOINT",
  "ENV",
  "EXPOSE",
  "FROM",
  "HEALTHCHECK",
  "LABEL",
  "MAINTAINER",
  "ONBUILD",
  "RUN",
  "SHELL",
  "STOPSIGNAL",
  "USER",
  "VOLUME",
  "WORKDIR",
]);

// The only instructions BuildKit supports heredocs on.
const HEREDOC_INSTRUCTIONS = new Set(["ADD", "COPY", "RUN"]);

// BuildKit ends the keyword at one of these blanks (`reWhitespace` in its
// parser.go). The arguments may hold any character, a lone carriage return
// and U+2028 included.
const INSTRUCTION_RE = /^(?<inst>[A-Za-z]+)(?<args>[\t\v\f\r ][\s\S]*)?$/u;

// A heredoc opener as BuildKit's line lexer finds one. It splits the line into
// words, keeps any blanks after `<<` in the same word, and takes a word that
// starts with `<<` or `<<-` as an opener. So `<< EOF` opens a heredoc and
// `<<- EOF` does not, as `<<-` is a word of its own there. The delimiter may
// quote all or part of itself (`<<'EOF'`, `<<EO"F"`).
// A word may put a file descriptor in front (`3<<EOF`), and that opens a
// heredoc too. So `$(( 1<<3 ))` opens one that never ends, and BuildKit
// fails that build. `$((1<<3))` opens nothing, as `<<` is inside the word.
// A word with another `<` after the delimiter opens nothing, so
// `$(( 1<<2<3 ))` builds.
// One difference keeps shell text out. The delimiter ends at a shell
// operator but not at `)`, so `$((1 << 3))` opens nothing. BuildKit fails
// that build on an unterminated `3))`.
// Callers only pass RUN, COPY and ADD lines, and findHeredocOpeners drops an
// opener inside a quoted string. Global, as one line can open several
// (`COPY <<FILE1 <<FILE2 /dest/`).
const HEREDOC_OPENER_RE =
  /<<(?:(?<dash>-)|\s+|(?!-))(?<word>[^\s<>;&|()]+)(?=[\s>;&|]|$)/gu;

// BuildKit reads the delimiter as a shell word: quotes go, and outside them a
// backslash escapes the next character, so `<<\EOF` ends at `EOF`. A quote
// left over has no partner, and BuildKit rejects the opener.
const DELIMITER_PART_RE =
  /'(?<single>[^']*)'|"(?<double>[^"]*)"|\\(?<escaped>.)/gu;

// A line that a template engine replaces before BuildKit reads the file, such
// as `{% if dev %}`, `<% end %>`, `@BASE@`, `%%FROM%%` and `$EXTRA_STEPS`.
const TEMPLATE_LINE_RE = /^(?:\{[#%{]|<%|__|[$%@])/u;

const QUOTE_RE = /['"]/u;
const DIGIT_RE = /\d/u;
const WHITESPACE_RE = /\s/u;

// Go counts this as a space and JavaScript does not.
const NEXT_LINE = "\u0085";

// BuildKit ends a heredoc only on a line that is exactly the delimiter.
// With `<<-` it strips leading tabs (not spaces) before comparing.
export interface HeredocOpener {
  // Where the word starts, at its file descriptor if it names one.
  index: number;
  // Where the word ends.
  end: number;
  // 0 is stdin, which a shell reads as its script.
  fd: number;
  name: string;
  stripTabs: boolean;
}

interface ParserState {
  instructions: DockerfileInstruction[];
  // The instruction's lines read so far, joined, without a heredoc body.
  header: string;
  // Whether a blank came before the escape character of the last line.
  headerEndsInBlank: boolean;
  currentInstruction: string;
  currentArgs: string;
  startLine: number;
  rawAccumulator: string[];
  heredocQueue: HeredocOpener[];
  heredocHeader: string | null;
  escapeCharacter: string;
  // The first line that starts an instruction BuildKit does not know.
  unknownLine: number | null;
  hasTemplateLine: boolean;
}

const createParserState = (escapeCharacter: string): ParserState => ({
  currentArgs: "",
  currentInstruction: "",
  escapeCharacter,
  hasTemplateLine: false,
  header: "",
  headerEndsInBlank: false,
  heredocHeader: null,
  heredocQueue: [],
  instructions: [],
  rawAccumulator: [],
  startLine: 0,
  unknownLine: null,
});

const closeInstruction = (state: ParserState): void => {
  if (state.currentInstruction) {
    const instruction: DockerfileInstruction = {
      args: state.currentArgs,
      instruction: state.currentInstruction,
      line: state.startLine,
      raw: state.rawAccumulator.join("\n"),
    };

    if (state.heredocHeader !== null) {
      instruction.heredocHeader = state.heredocHeader;
    }

    state.instructions.push(instruction);
  }

  state.header = "";
  state.headerEndsInBlank = false;
  state.currentInstruction = "";
  state.currentArgs = "";
  state.heredocHeader = null;
  state.rawAccumulator = [];
};

// BuildKit drops every carriage return that ends a line, as in the `\r\r\n`
// that converting line endings twice leaves.
const withoutLineEnd = (rawLine: string): string => {
  let end = rawLine.length;

  while (rawLine[end - 1] === "\r") {
    end -= 1;
  }

  return rawLine.slice(0, end);
};

const matchInstructionKeyword = (
  lineContent: string
): { instruction: string; args: string } | null => {
  const groups = INSTRUCTION_RE.exec(lineContent)?.groups;
  const instruction = groups?.inst.toUpperCase();

  return hasText(instruction) && DOCKERFILE_KEYWORDS.has(instruction)
    ? { args: groups?.args?.trim() ?? "", instruction }
    : null;
};

// Where the word that holds the `<<` at `index` starts, when only a run of
// digits stands before the `<<` in it.
const wordStart = (line: string, index: number): number | null => {
  let start = index;

  while (start > 0 && DIGIT_RE.test(line[start - 1])) {
    start -= 1;
  }

  return start === 0 || WHITESPACE_RE.test(line[start - 1]) ? start : null;
};

// Openers are matched on the original text (a quoted delimiter like
// <<'EOT' must keep its name) and then dropped when the `<<` itself sits
// inside a quoted string. The masked copy has a space there instead.
export const findHeredocOpeners = (line: string): HeredocOpener[] => {
  const masked = maskQuotedText(line);

  return [...line.matchAll(HEREDOC_OPENER_RE)].flatMap((match) => {
    const word = match.groups?.word ?? "";
    const start = wordStart(line, match.index);

    return masked[match.index] === "<" &&
      start !== null &&
      !QUOTE_RE.test(word.replaceAll(DELIMITER_PART_RE, ""))
      ? [
          {
            end: match.index + match[0].length,
            fd: Number(line.slice(start, match.index)),
            index: start,
            name: word.replaceAll(
              DELIMITER_PART_RE,
              "$<single>$<double>$<escaped>"
            ),
            stripTabs: match.groups?.dash === "-",
          },
        ]
      : [];
  });
};

export const isHeredocEnd = (
  rawLine: string,
  delimiter: HeredocOpener
): boolean => {
  const line = withoutLineEnd(rawLine);

  return (
    (delimiter.stripTabs ? line.replace(/^\t+/u, "") : line) === delimiter.name
  );
};

const processHeredocLine = (
  state: ParserState,
  rawLine: string,
  trimmed: string
): void => {
  if (isHeredocEnd(rawLine, state.heredocQueue[0])) {
    state.heredocQueue.shift();
  } else {
    state.currentArgs += (state.currentArgs ? " " : "") + trimmed;
  }

  if (state.heredocQueue.length === 0) {
    closeInstruction(state);
  }
};

const canOpenHeredoc = (state: ParserState): boolean => {
  const instruction =
    state.currentInstruction === "ONBUILD"
      ? matchInstructionKeyword(state.currentArgs)?.instruction
      : state.currentInstruction;

  return instruction !== undefined && HEREDOC_INSTRUCTIONS.has(instruction);
};

const finishHeader = (state: ParserState): void => {
  const matched = matchInstructionKeyword(state.header);

  if (matched === null) {
    state.unknownLine ??= state.startLine;
    state.hasTemplateLine ||= TEMPLATE_LINE_RE.test(state.header);
  }

  state.currentInstruction = matched?.instruction ?? "";
  state.currentArgs = matched?.args ?? "";

  if (canOpenHeredoc(state) && state.currentArgs.includes("<<")) {
    state.heredocQueue = findHeredocOpeners(state.currentArgs);

    if (state.heredocQueue.length > 0) {
      state.heredocHeader = state.currentArgs;

      return;
    }
  }

  closeInstruction(state);
};

// The text before the escape character that continues a line, or null when the
// line ends its instruction. As in BuildKit, only spaces and tabs may follow
// the escape character, and one that follows another continues nothing, so
// `COPY a.txt C:\\` is a finished line.
const textBeforeEscape = (
  line: string,
  escapeCharacter: string
): string | null => {
  let end = line.length;

  while (line[end - 1] === " " || line[end - 1] === "\t") {
    end -= 1;
  }

  return line[end - 1] === escapeCharacter && line[end - 2] !== escapeCharacter
    ? line.slice(0, end - 1)
    : null;
};

const isBlank = (char: string | undefined): boolean =>
  char !== undefined && WHITESPACE_RE.test(char);

// BuildKit joins the lines of an instruction with nothing between them, so a
// word may go on in the next line. The blanks around a break become one space.
const processInstructionLine = (
  state: ParserState,
  line: string,
  lineNum: number
): void => {
  const continued = textBeforeEscape(line, state.escapeCharacter);
  const part = continued ?? line;
  const text = part.trim();

  if (state.header === "") {
    state.startLine = lineNum;
  }

  const separatesWords =
    state.header !== "" && (state.headerEndsInBlank || isBlank(part[0]));

  if (text === "") {
    state.headerEndsInBlank = separatesWords;
  } else {
    state.header += (separatesWords ? " " : "") + text;
    state.headerEndsInBlank = isBlank(part.at(-1));
  }

  if (continued === null) {
    finishHeader(state);
  }
};

// A frontend other than Docker's may know more instructions.
const usesDockerfileSyntax = (content: string): boolean => {
  const { syntax } = parseDockerfileDirectives(content);

  return (
    syntax === undefined ||
    DOCKERFILE_FRONTENDS.has(parseFrontendImage(syntax.value).name)
  );
};

// Skipping an instruction BuildKit does not know would report on a part of
// the file. The message does not quote the line, which may hold a secret.
const rejectUnknownInstruction = (
  { hasTemplateLine, instructions, unknownLine }: ParserState,
  content: string,
  file: string
): void => {
  // A file with no known instruction is not a Dockerfile, whatever its name.
  if (
    unknownLine === null ||
    instructions.length === 0 ||
    hasTemplateLine ||
    !usesDockerfileSyntax(content)
  ) {
    return;
  }

  throw new ParseError({
    file,
    message: `Unknown instruction: line ${unknownLine} does not start with a Dockerfile keyword. BuildKit rejects this Dockerfile too.`,
  });
};

export const parseDockerfile = (
  content: string,
  file = "Dockerfile"
): DockerfileInstruction[] => {
  const state = createParserState(getEscapeCharacter(content, file));
  const lines = content.split(/\r?\n/u);

  for (const [i, rawLine] of lines.entries()) {
    const line = withoutLineEnd(rawLine).replaceAll(NEXT_LINE, " ");
    const trimmed = line.trim();
    const lineNum = i + 1;
    const insideHeredoc = state.heredocQueue.length > 0;

    // Comment lines are dropped by Docker's parser even mid-continuation, so
    // keep them out of args AND `raw` — raw-based rules must not see them.
    // Heredoc bodies are exempt: a leading `#` there is shell content.
    // Blank lines never carry instruction text. Outside a heredoc they are
    // skipped even mid-continuation. BuildKit does the same (with a
    // deprecation warning) instead of ending the instruction there.
    if (!insideHeredoc && (trimmed.startsWith("#") || trimmed === "")) {
      continue;
    }

    state.rawAccumulator.push(rawLine);

    if (insideHeredoc) {
      processHeredocLine(state, rawLine, trimmed);
    } else {
      processInstructionLine(state, line, lineNum);
    }
  }

  // The last line of the file may end in an escape character.
  if (state.header !== "" && state.heredocQueue.length === 0) {
    finishHeader(state);
  }

  // A heredoc that never closed swallowed every following instruction, so
  // the rules would scan a truncated file and report it clean. BuildKit
  // rejects this Dockerfile too, so fail it rather than scan a fiction.
  if (state.heredocQueue.length > 0) {
    throw new ParseError({
      file,
      message: `Unterminated heredoc: delimiter "${state.heredocQueue[0].name}" (opened on line ${state.startLine}) never closed. BuildKit rejects this Dockerfile too.`,
    });
  }

  rejectUnknownInstruction(state, content, file);

  return state.instructions;
};
