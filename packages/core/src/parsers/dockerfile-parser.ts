import { ParseError } from "../errors";
import { hasText } from "../text";
import type { DockerfileInstruction } from "../types/index";
import { splitBuildKitWords } from "./buildkit-words";
import type { BuildKitWord } from "./buildkit-words";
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

// A word that opens a heredoc. BuildKit takes the rest of the word as the
// delimiter, so `<<EOF;` ends at a line `EOF;`, and `$((1 << 3))` at `3))`.
const HEREDOC_WORD_RE = /^(?<fd>\d*)<<(?<dash>-?)(?<delimiter>[^<]*)$/u;
const SHELL_OPERATOR_RE = /[;&|()>]/u;

// A line that a template engine replaces before BuildKit reads the file, such
// as `{% if dev %}`, `<% end %>`, `@BASE@`, `%%FROM%%` and `$EXTRA_STEPS`.
const TEMPLATE_LINE_RE = /^(?:\{[#%{]|<%|__|[$%@])/u;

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

// How much of the word a shell reads as the redirection. It ends at an
// operator, as in `<<EOF; echo done`, and the `<<` in `${V:-a <<EOF}` is text.
const redirectionLength = (
  line: string,
  { start, text }: BuildKitWord
): number => {
  if (!line.startsWith(text, start)) {
    return 0;
  }

  const operator = maskQuotedText(text).search(SHELL_OPERATOR_RE);

  return operator === -1 ? text.length : operator;
};

// The heredocs that a RUN, COPY or ADD line opens, as BuildKit finds them. On a
// line its lexer cannot read, such as one with an apostrophe in a comment, it
// opens none and reads the next line as an instruction.
export const findHeredocOpeners = (line: string): HeredocOpener[] =>
  (splitBuildKitWords(line, true) ?? []).flatMap((word) => {
    const {
      dash,
      delimiter = "",
      fd,
    } = HEREDOC_WORD_RE.exec(word.text)?.groups ?? {};

    const [name, ...rest] = splitBuildKitWords(delimiter, false) ?? [];

    return name === undefined || rest.length > 0
      ? []
      : [
          {
            end: word.start + redirectionLength(line, word),
            fd: Number(fd),
            index: word.start,
            name: name.text,
            stripTabs: dash === "-",
          },
        ];
  });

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
