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

const INSTRUCTION_LINE_RE = /^(?<inst>[A-Za-z]+)\s+(?<args>(?:\S.*)?)$/u;

// Matches a BuildKit heredoc opener like <<EOF, <<-EOF, <<'EOF', <<"EOF".
// Three constraints keep this from matching shell constructs that aren't
// Dockerfile heredocs: (1) `<<` must be preceded by start-of-line or
// whitespace, so `1<<3` (shell arithmetic) doesn't match and every
// character-shifted alignment inside `<<<` (here-strings) fails too; (2) the
// delimiter must be attached directly to `<<` with no whitespace, so
// `$((1 << 3))` and shell `cat << EOF` (both redirection, not a Dockerfile
// heredoc) don't match; (3) callers only invoke this for RUN/COPY/ADD, alone
// or as an ONBUILD trigger, the only instructions BuildKit supports heredocs
// on. A fourth constraint lives in findHeredocDelimiters: an opener whose `<<`
// sits inside a quoted string (`RUN echo "text <<EOF more"`) is discarded.
// Global so a single line (e.g. `COPY <<FILE1 <<FILE2 /dest/`) can open more
// than one. BuildKit takes any word as the delimiter (`<<END-OF-SCRIPT`,
// `<<nginx.conf`), so the name ends at the next whitespace, quote or shell
// operator.
const HEREDOC_OPENER_RE =
  /(?<=^|\s)<<(?<dash>-?)(?<quote>['"]?)(?<delim>[^\s'"<>;&|()]+)\k<quote>/gu;

const ESCAPED_CHARACTER = /\\(?<character>.)/gu;

// BuildKit ends a heredoc only on a line that is exactly the delimiter.
// With `<<-` it strips leading tabs (not spaces) before comparing.
interface HeredocDelimiter {
  name: string;
  stripTabs: boolean;
}

interface ParserState {
  instructions: DockerfileInstruction[];
  currentInstruction: string;
  currentArgs: string;
  startLine: number;
  rawAccumulator: string[];
  heredocQueue: HeredocDelimiter[];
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
  const match = INSTRUCTION_LINE_RE.exec(lineContent);
  const matchedWord = match?.groups?.inst.toUpperCase();

  if (hasText(matchedWord) && DOCKERFILE_KEYWORDS.has(matchedWord)) {
    return { args: match?.groups?.args ?? "", instruction: matchedWord };
  }

  const word = lineContent.trim().toUpperCase();

  if (DOCKERFILE_KEYWORDS.has(word)) {
    return { args: "", instruction: word };
  }

  return null;
};

// BuildKit reads an unquoted delimiter as a shell word, so `<<\EOF` ends at
// `EOF`. Quotes keep the backslash.
const delimiterName = (groups: Record<string, string> | undefined): string => {
  const name = groups?.delim ?? "";

  return groups?.quote === ""
    ? name.replaceAll(ESCAPED_CHARACTER, "$<character>")
    : name;
};

// Openers are matched on the original text (a quoted delimiter like
// <<'EOT' must keep its name) and then dropped when the `<<` itself sits
// inside a quoted string — the masked copy has a space there instead.
const findHeredocDelimiters = (lineContent: string): HeredocDelimiter[] => {
  const masked = maskQuotedText(lineContent);

  return [...lineContent.matchAll(HEREDOC_OPENER_RE)].flatMap((match) =>
    masked[match.index] === "<"
      ? [
          {
            name: delimiterName(match.groups),
            stripTabs: match.groups?.dash === "-",
          },
        ]
      : []
  );
};

const isHeredocEnd = (rawLine: string, delimiter: HeredocDelimiter): boolean =>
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
    state.heredocQueue = findHeredocDelimiters(state.currentArgs);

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
    const trimmed = rawLine.trim();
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
