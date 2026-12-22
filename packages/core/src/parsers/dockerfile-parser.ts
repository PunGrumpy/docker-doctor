import { ParseError } from "../errors";
import { hasText } from "../text";
import type { DockerfileInstruction } from "../types/index";
import { getEscapeCharacter } from "./dockerfile-directives";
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
  currentInstruction: string;
  currentArgs: string;
  startLine: number;
  rawAccumulator: string[];
  heredocQueue: HeredocOpener[];
  heredocHeader: string | null;
  escapeCharacter: string;
}

const createParserState = (escapeCharacter: string): ParserState => ({
  currentArgs: "",
  currentInstruction: "",
  escapeCharacter,
  heredocHeader: null,
  heredocQueue: [],
  instructions: [],
  rawAccumulator: [],
  startLine: 0,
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

  state.currentInstruction = "";
  state.currentArgs = "";
  state.heredocHeader = null;
  state.rawAccumulator = [];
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
): boolean =>
  (delimiter.stripTabs ? rawLine.replace(/^\t+/u, "") : rawLine) ===
  delimiter.name;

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
  if (canOpenHeredoc(state) && state.currentArgs.includes("<<")) {
    state.heredocQueue = findHeredocOpeners(state.currentArgs);

    if (state.heredocQueue.length > 0) {
      state.heredocHeader = state.currentArgs;

      return;
    }
  }

  closeInstruction(state);
};

// BuildKit continues a line only when the character before the trailing escape
// is not the escape character too, so `COPY a.txt C:\\` is a finished line.
const continuesLine = (line: string, escapeCharacter: string): boolean =>
  line.endsWith(escapeCharacter) && line.at(-2) !== escapeCharacter;

const processInstructionLine = (
  state: ParserState,
  trimmed: string,
  lineNum: number
): void => {
  let lineContent = trimmed;

  const hasContinuation = continuesLine(lineContent, state.escapeCharacter);

  if (hasContinuation) {
    lineContent = lineContent.slice(0, -1).trim();
  }

  if (state.currentInstruction) {
    state.currentArgs += (state.currentArgs ? " " : "") + lineContent;
  } else {
    state.startLine = lineNum;
    const matched = matchInstructionKeyword(lineContent);

    if (matched) {
      state.currentInstruction = matched.instruction;
      state.currentArgs = matched.args;
    }
  }

  if (!hasContinuation) {
    finishHeader(state);
  }
};

export const parseDockerfile = (
  content: string,
  file = "Dockerfile"
): DockerfileInstruction[] => {
  const state = createParserState(getEscapeCharacter(content, file));
  const lines = content.split(/\r?\n/u);

  for (const [i, rawLine] of lines.entries()) {
    const trimmed = rawLine.replaceAll(NEXT_LINE, " ").trim();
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
      processInstructionLine(state, trimmed, lineNum);
    }
  }

  if (state.currentInstruction && state.heredocQueue.length === 0) {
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

  return state.instructions;
};
