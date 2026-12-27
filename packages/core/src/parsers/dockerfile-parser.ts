import { ParseError } from "../errors";
import type { DockerfileInstruction } from "../types/index";
import { splitBuilderFlags } from "./builder-flags";
import { splitBuildKitWords } from "./buildkit-words";
import type { BuildKitWord } from "./buildkit-words";
import {
  DEFAULT_ESCAPE,
  DOCKERFILE_FRONTENDS,
  getEscapeCharacter,
  parseDockerfileDirectives,
  parseFrontendImage,
  stripLeadingBom,
  withoutLineEnd,
} from "./dockerfile-directives";
import {
  hasDockerfilePrefix,
  isDocument,
  looksMisspelled,
  startsDockerfile,
} from "./dockerfile-start";
import { isTemplateName, isTemplateText } from "./dockerfile-template";
import { parseExecForm } from "./exec-form";
import { replaceNextLine, trimGoSpace } from "./go-space";
import { maskQuotedText } from "./shell-quotes";

const KEYWORDS = [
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
];

const DOCKERFILE_KEYWORDS = new Set(KEYWORDS);
const LONGEST_KEYWORD = Math.max(...KEYWORDS.map(({ length }) => length));

// The letters a keyword can start with, up to the whole word.
const KEYWORD_STARTS = new Set(
  KEYWORDS.flatMap((keyword) =>
    Array.from(keyword, (_letter, index) => keyword.slice(0, index + 1))
  )
);

// The only instructions BuildKit supports heredocs on.
const HEREDOC_INSTRUCTIONS = new Set(["ADD", "COPY", "RUN"]);

// BuildKit has flags for these, and the rules look for them in the arguments.
const FLAG_INSTRUCTIONS = new Set([
  "ADD",
  "COPY",
  "FROM",
  "HEALTHCHECK",
  "RUN",
]);

// BuildKit ends the keyword at one of these blanks (`reWhitespace` in its
// parser.go). The arguments may hold any character, a lone carriage return
// and U+2028 included.
const INSTRUCTION_RE = /^(?<inst>[A-Za-z]+)(?<args>[\t\v\f\r ][\s\S]*)?$/u;

// A word that opens a heredoc. BuildKit takes the rest of the word as the
// delimiter, so `<<EOF;` ends at a line `EOF;`, and `$((1 << 3))` at `3))`.
const HEREDOC_WORD_RE = /^(?<fd>\d*)<<(?<dash>-?)(?<delimiter>[^<]*)$/u;

// BuildKit drops the blanks after `<<`, and then Go's scanner drops one byte
// order mark.
const BEFORE_DELIMITER_RE = /^[\t\r ]*\uFEFF?/u;
const SHELL_OPERATOR_RE = /[;&|()>]/u;

// BuildKit ends a heredoc only on a line that is exactly the delimiter.
// With `<<-` it strips leading tabs (not spaces) before comparing.
export interface HeredocOpener {
  // Where the word starts, at its file descriptor if it names one.
  index: number;
  // Where a shell stops reading the redirection, which may be inside the word.
  end: number;
  // 0 is stdin, which a shell reads as its script.
  fd: number;
  name: string;
  stripTabs: boolean;
}

interface UnknownLine {
  line: number;
  text: string;
}

interface ParserState {
  instructions: DockerfileInstruction[];
  // The instruction's lines read so far as BuildKit joins them, without a
  // heredoc body.
  written: string;
  // The same with one blank for those around a line break, as rules read it.
  header: string;
  // The blanks read since the last text of the header.
  headerBlanks: string;
  currentInstruction: string;
  currentArgs: string;
  startLine: number;
  rawAccumulator: string[];
  heredocs: HeredocOpener[];
  // How many of the heredocs have ended.
  heredocsEnded: number;
  heredocHeader: string | null;
  heredocStart: number;
  escapeCharacter: string;
  // Whether text stands between the instructions, as in a document.
  hasText: boolean;
  // What stands where an instruction should start and is none that BuildKit
  // knows.
  unknownLines: UnknownLine[];
}

const createParserState = (
  escapeCharacter: string,
  hasText: boolean
): ParserState => ({
  currentArgs: "",
  currentInstruction: "",
  escapeCharacter,
  hasText,
  header: "",
  headerBlanks: "",
  heredocHeader: null,
  heredocStart: 0,
  heredocs: [],
  heredocsEnded: 0,
  instructions: [],
  rawAccumulator: [],
  startLine: 0,
  unknownLines: [],
  written: "",
});

const openHeredoc = ({
  heredocs,
  heredocsEnded,
}: ParserState): HeredocOpener | undefined => heredocs[heredocsEnded];

const closeInstruction = (state: ParserState): void => {
  if (state.currentInstruction) {
    const instruction: DockerfileInstruction = {
      args: state.currentArgs,
      instruction: state.currentInstruction,
      line: state.startLine,
      raw: state.rawAccumulator.join("\n"),
    };

    if (state.escapeCharacter !== DEFAULT_ESCAPE) {
      instruction.escapeCharacter = state.escapeCharacter;
    }

    if (state.heredocHeader !== null) {
      instruction.heredocHeader = state.heredocHeader;
      instruction.heredocStart = state.heredocStart;
    }

    state.instructions.push(instruction);
  }

  state.header = "";
  state.headerBlanks = "";
  state.written = "";
  state.currentInstruction = "";
  state.currentArgs = "";
  state.heredocHeader = null;
  state.heredocs = [];
  state.heredocsEnded = 0;
  state.rawAccumulator = [];
};

interface Header {
  instruction: string;
  // The keyword behind an ONBUILD.
  trigger?: string;
  // The flags and the command.
  args: string;
  // What stands behind the flags, those of a trigger included.
  command: string;
}

const matchInstruction = (
  line: string,
  escapeCharacter: string
): Header | null => {
  const { args = "", inst = "" } = INSTRUCTION_RE.exec(line)?.groups ?? {};
  const instruction = inst.toUpperCase();

  if (!DOCKERFILE_KEYWORDS.has(instruction)) {
    return null;
  }

  const { command, written } = splitBuilderFlags(args, escapeCharacter);

  // The command of `RUN -- --network=host make` starts with no flag.
  const flagEnd =
    command.startsWith("--") && FLAG_INSTRUCTIONS.has(instruction) ? "-- " : "";

  return { args: written + flagEnd + command, command, instruction };
};

/** Splits the line of an instruction as BuildKit joins it. */
export const readHeader = (
  line: string,
  escapeCharacter: string
): Header | null => {
  const header = matchInstruction(line, escapeCharacter);

  if (header?.instruction !== "ONBUILD") {
    return header;
  }

  const trigger = matchInstruction(header.command, escapeCharacter);

  if (trigger === null) {
    return header;
  }

  const keyword = header.command.slice(0, trigger.instruction.length);

  return {
    args: `${keyword} ${trigger.args}`,
    command: trigger.command,
    instruction: header.instruction,
    trigger: trigger.instruction,
  };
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
export const findHeredocOpeners = (line: string): HeredocOpener[] => {
  const words = splitBuildKitWords(line, true) ?? [];

  return words.flatMap((word) => {
    const {
      dash,
      delimiter = "",
      fd,
    } = HEREDOC_WORD_RE.exec(word.text)?.groups ?? {};

    const [name] =
      splitBuildKitWords(delimiter.replace(BEFORE_DELIMITER_RE, ""), false) ??
      [];

    // No shell reads a RUN of one heredoc word. BuildKit runs its body.
    const length =
      words.length === 1 ? word.text.length : redirectionLength(line, word);

    return name === undefined
      ? []
      : [
          {
            end: word.start + length,
            fd: Number(fd),
            index: word.start,
            name: name.text,
            stripTabs: dash === "-",
          },
        ];
  });
};

export const isHeredocEnd = (
  rawLine: string,
  delimiter: Pick<HeredocOpener, "name" | "stripTabs">
): boolean => {
  const line = withoutLineEnd(rawLine);

  return (
    (delimiter.stripTabs ? line.replace(/^\t+/u, "") : line) === delimiter.name
  );
};

const processHeredocLine = (
  state: ParserState,
  heredoc: HeredocOpener,
  rawLine: string,
  trimmed: string
): void => {
  if (isHeredocEnd(rawLine, heredoc)) {
    state.heredocsEnded += 1;
  } else {
    state.currentArgs += (state.currentArgs ? " " : "") + trimmed;
  }

  if (openHeredoc(state) === undefined) {
    closeInstruction(state);
  }
};

const isExecForm = (command: string): boolean =>
  parseExecForm(command) !== null;

// A command written as a JSON array opens none, whatever its flags hold.
const canOpenHeredoc = ({
  args,
  command,
  instruction,
  trigger = instruction,
}: Header): boolean =>
  HEREDOC_INSTRUCTIONS.has(trigger) &&
  args.includes("<<") &&
  !isExecForm(command);

const hasSameNames = (left: HeredocOpener[], right: HeredocOpener[]): boolean =>
  left.length === right.length &&
  left.every(({ name }, index) => name === right[index].name);

// The arguments as rules read them. A string in a JSON array can hold U+0085
// but not the tab around a line break, so the text as written says whether the
// command is in exec form.
const readArgs = (written: Header, header: Header): string => {
  const command = replaceNextLine(header.command);

  return isExecForm(command) === isExecForm(written.command)
    ? replaceNextLine(header.args)
    : written.args;
};

const finishHeader = (state: ParserState): void => {
  const { escapeCharacter } = state;
  const line = trimGoSpace(state.written);
  const written = readHeader(line, escapeCharacter);

  const header =
    state.header === line ? written : readHeader(state.header, escapeCharacter);

  if (written === null || header === null) {
    state.unknownLines.push({ line: state.startLine, text: state.header });
    closeInstruction(state);

    return;
  }

  state.currentInstruction = header.instruction;
  state.currentArgs = readArgs(written, header);

  if (canOpenHeredoc(written)) {
    state.heredocs = findHeredocOpeners(line);

    if (state.heredocs.length > 0) {
      const openers = findHeredocOpeners(state.currentArgs);

      // A delimiter in quotes holds its blanks, those around a break included.
      if (!hasSameNames(openers, state.heredocs)) {
        state.currentArgs = written.args;
      }

      state.heredocHeader = state.currentArgs;
      state.heredocStart = state.rawAccumulator.length;

      return;
    }
  }

  closeInstruction(state);
};

// The text before the escape character that continues a line, or null when the
// line ends its instruction. As in BuildKit, only spaces and tabs may follow
// the escape character, and one that follows another continues nothing, so
// `COPY a.txt C:\\` is a finished line.
export const textBeforeEscape = (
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

// Whether the next line can still complete a keyword, as `ER root` does below
// `US\`.
const canBecomeKeyword = ({ header, headerBlanks }: ParserState): boolean =>
  header === "" ||
  (headerBlanks === "" &&
    header.length <= LONGEST_KEYWORD &&
    KEYWORD_STARTS.has(header.toUpperCase()));

const isUnknown = (state: ParserState): boolean =>
  !canBecomeKeyword(state) &&
  readHeader(state.header, state.escapeCharacter) === null;

// Whether the text so far, such as `use\` in a document, completes no keyword
// with the line. An instruction that starts there stands below a line of text.
const startsBelowText = (state: ParserState, line: string): boolean => {
  const { escapeCharacter, header } = state;

  if (!state.hasText || header === "" || !canBecomeKeyword(state)) {
    return false;
  }

  const part = textBeforeEscape(line, escapeCharacter) ?? line;

  return (
    readHeader(trimGoSpace(part), escapeCharacter) !== null &&
    readHeader(header + part, escapeCharacter) === null
  );
};

// BuildKit joins the lines of an instruction with nothing between them, so a
// word may go on in the next line. The blanks around a break stay there, and
// the text the rules read has one for them.
const processInstructionLine = (
  state: ParserState,
  line: string,
  lineNum: number
): void => {
  const continued = textBeforeEscape(line, state.escapeCharacter);
  const part = continued ?? line;
  const text = trimGoSpace(part);
  const textStart = part.indexOf(text);
  const keywordWasOpen = canBecomeKeyword(state);

  state.written += part;

  if (state.header === "") {
    state.startLine = lineNum;
    state.header = text;
    state.headerBlanks = part.slice(textStart + text.length);
  } else if (text === "") {
    state.headerBlanks += part;
  } else {
    const hasBlanks = state.headerBlanks !== "" || textStart > 0;

    state.header += (hasBlanks ? " " : "") + text;
    state.headerBlanks = part.slice(textStart + text.length);
  }

  // A line of text may end in a backslash too. It is dropped, and the
  // instruction below it is not.
  const isText = state.hasText && keywordWasOpen && isUnknown(state);

  if (continued === null || isText) {
    finishHeader(state);
  }
};

/**
 * Whether Docker's own frontend reads the text. Another frontend may know more
 * instructions.
 */
export const usesDockerfileSyntax = (content: string): boolean => {
  const { syntax } = parseDockerfileDirectives(content);

  return (
    syntax === undefined ||
    DOCKERFILE_FRONTENDS.has(parseFrontendImage(syntax.value).name)
  );
};

// Whether the unknown line is a mistake in a Dockerfile. `dockerfile.site` with
// the line `user nginx;` is none, so a file with such a name has to start with a
// FROM, an ARG or a mistake like `FRMO node:22`. `RUN\` above `USER node` is a
// mistake too, one line that only a document reads as two instructions.
const isMistake = (
  first: DockerfileInstruction,
  unknown: UnknownLine,
  file: string
): boolean => {
  if (!hasDockerfilePrefix(file)) {
    return true;
  }

  if (isDocument(file)) {
    return false;
  }

  if (first.line === unknown.line) {
    return true;
  }

  return first.line < unknown.line
    ? startsDockerfile(first)
    : looksMisspelled(unknown.text);
};

// The first line on which Docker's own frontend fails, or null when it knows
// each instruction or does not read the file as it stands. A file with no known
// instruction is not a Dockerfile, whatever its name.
const findRejectedLine = (
  { instructions, unknownLines }: ParserState,
  content: string,
  file: string
): number | null => {
  const [first] = instructions;
  const [unknown] = unknownLines;

  if (first === undefined || unknown === undefined) {
    return null;
  }

  const isTemplate =
    isTemplateName(file) ||
    unknownLines.some(({ text }) => isTemplateText(text));

  const isReadAsItStands = !isTemplate && usesDockerfileSyntax(content);

  return isReadAsItStands && isMistake(first, unknown, file)
    ? unknown.line
    : null;
};

const processLine = (
  state: ParserState,
  rawLine: string,
  lineNum: number
): void => {
  const line = withoutLineEnd(
    lineNum === 1 ? stripLeadingBom(rawLine) : rawLine
  );

  const trimmed = trimGoSpace(line);
  const heredoc = openHeredoc(state);

  // Comment lines are dropped by Docker's parser even mid-continuation, so
  // keep them out of args AND `raw` — raw-based rules must not see them.
  // Heredoc bodies are exempt: a leading `#` there is shell content.
  // Blank lines never carry instruction text. Outside a heredoc they are
  // skipped even mid-continuation. BuildKit does the same (with a
  // deprecation warning) instead of ending the instruction there.
  if (heredoc === undefined && (trimmed.startsWith("#") || trimmed === "")) {
    return;
  }

  if (heredoc === undefined && startsBelowText(state, line)) {
    finishHeader(state);
  }

  state.rawAccumulator.push(rawLine);

  if (heredoc === undefined) {
    processInstructionLine(state, line, lineNum);
  } else {
    processHeredocLine(state, heredoc, rawLine, trimmed);
  }
};

interface ReadingOptions {
  /**
   * Whether text stands between the instructions, as in a document. A backslash
   * at the end of such a line continues nothing. BuildKit knows no text, so a
   * line with an unknown instruction goes on in the next one by default.
   */
  hasText?: boolean;
  /** Stops after as many instructions, known or not. */
  limit?: number;
}

/**
 * Reads text that may be no Dockerfile. A line that starts no instruction and
 * a heredoc that never closes are no error here, as they are for
 * parseDockerfile.
 */
export const readInstructions = (
  content: string,
  escapeCharacter: string,
  { hasText = false, limit = Number.POSITIVE_INFINITY }: ReadingOptions = {}
): ParserState => {
  const state = createParserState(escapeCharacter, hasText);

  for (const [index, rawLine] of content.split(/\r?\n/u).entries()) {
    if (state.instructions.length + state.unknownLines.length >= limit) {
      break;
    }

    processLine(state, rawLine, index + 1);
  }

  // The last line of the file may end in an escape character. When it holds
  // nothing else, BuildKit reads an instruction without a keyword there.
  if (state.rawAccumulator.length > 0 && openHeredoc(state) === undefined) {
    finishHeader(state);
  }

  return state;
};

/**
 * The instructions of a file that parseDockerfile accepts. A line that starts
 * none is text, and an instruction may stand below it.
 */
export const readKnownInstructions = (
  content: string,
  escapeCharacter: string
): DockerfileInstruction[] => {
  const { instructions, unknownLines } = readInstructions(
    content,
    escapeCharacter
  );

  return unknownLines.length === 0
    ? instructions
    : readInstructions(content, escapeCharacter, { hasText: true })
        .instructions;
};

export const parseDockerfile = (
  content: string,
  file = "Dockerfile"
): DockerfileInstruction[] => {
  const escapeCharacter = getEscapeCharacter(content, file);
  let state = readInstructions(content, escapeCharacter);
  let rejectedLine = findRejectedLine(state, content, file);

  // Each unknown line is text now, and an instruction may stand below it. For
  // BuildKit, `RUN\` above `USER node` is still one unknown instruction.
  if (rejectedLine === null && state.unknownLines.length > 0) {
    const { unknownLines } = state;

    state = readInstructions(content, escapeCharacter, { hasText: true });
    rejectedLine =
      findRejectedLine({ ...state, unknownLines }, content, file) ??
      findRejectedLine(state, content, file);
  }

  // A heredoc that never closed swallowed every following instruction, so
  // the rules would scan a truncated file and report it clean. BuildKit
  // rejects this Dockerfile too, so fail it rather than scan a fiction. No
  // reporter masks this message, so it does not quote the delimiter.
  if (openHeredoc(state) !== undefined) {
    throw new ParseError({
      file,
      message: `Unterminated heredoc: the one opened on line ${state.startLine} never closes. BuildKit rejects this Dockerfile too.`,
    });
  }

  // Skipping the line would report on a part of the file. The message does not
  // quote it, since it may hold a secret.
  if (rejectedLine !== null) {
    throw new ParseError({
      file,
      message: `Unknown instruction: line ${rejectedLine} does not start with a Dockerfile keyword. BuildKit rejects this Dockerfile too.`,
    });
  }

  return state.instructions;
};
