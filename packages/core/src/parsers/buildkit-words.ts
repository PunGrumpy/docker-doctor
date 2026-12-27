// BuildKit splits a line into words with a small lexer of its own, not with a
// shell. This follows `Lex` in its frontend/dockerfile/shell/lex.go for a line
// where no variable is set, so each variable stays as written. A stack takes
// the place of its recursion, since a hostile line can nest thousands of `${`.

import { GO_SPACE_RE } from "./go-space";

export interface BuildKitWord {
  // Where the word starts in the line. A word that starts inside a variable,
  // as in `${V:-a b}`, starts at its `$`.
  start: number;
  text: string;
}

// An open double quote, or a `${` with a word after its name.
interface Frame {
  close: '"' | "/" | "}";
  start: number;
  text: string;
  keepsEscapes: boolean;
  // Whether a backslash inside quotes is written twice, as it is in a pattern.
  doublesEscapes: boolean;
}

interface Lexer {
  line: string;
  at: number;
  // Whether quotes and escape characters stay in the words.
  raw: boolean;
  frames: Frame[];
  words: BuildKitWord[];
  word: string;
  wordStart: number;
}

const ESCAPE = "\\";
export const VARIABLE_NAME_RE = /\p{Nd}+|[@*#?$!-]|[\p{L}_][\p{L}\p{Nd}_]*/uy;
const HEREDOC_RE = /<<[\t\r ]*/uy;
const QUOTED_ESCAPES = new Set(['"', "$", ESCAPE]);

const PLAIN_MODIFIERS = new Set(["+", "-", "?"]);
const PATTERN_MODIFIERS = new Set(["#", "%"]);

const matchAt = (lexer: Lexer, pattern: RegExp): string => {
  pattern.lastIndex = lexer.at;

  const [match = ""] = pattern.exec(lexer.line) ?? [];
  lexer.at += match.length;

  return match;
};

const readChar = (lexer: Lexer): string => {
  const code = lexer.line.codePointAt(lexer.at);
  const char = code === undefined ? "" : String.fromCodePoint(code);
  lexer.at += char.length;

  return char;
};

const endWord = (lexer: Lexer): void => {
  if (lexer.word !== "") {
    lexer.words.push({ start: lexer.wordStart, text: lexer.word });
  }

  lexer.word = "";
};

const addToWord = (lexer: Lexer, text: string, start: number): void => {
  if (lexer.word === "") {
    lexer.wordStart = start;
  }

  lexer.word += text;
};

// Text that quotes or an escape character protect, so its blanks end no word.
const addProtected = (lexer: Lexer, text: string, start: number): void => {
  const frame = lexer.frames.at(-1);

  if (frame === undefined) {
    addToWord(lexer, text, start);
  } else {
    frame.text += text;
  }
};

const addText = (lexer: Lexer, text: string, start: number): void => {
  const frame = lexer.frames.at(-1);

  if (frame !== undefined) {
    frame.text += text;

    return;
  }

  for (const [index, part] of text.split(GO_SPACE_RE).entries()) {
    if (index > 0) {
      endWord(lexer);
    }

    addToWord(lexer, part, start);
  }
};

// BuildKit reads the word of a `${V:-word}` into the buffer that holds the
// word around it, so what came before the `$` is lost.
const openVariableWord = (lexer: Lexer, frame: Frame): void => {
  lexer.word = "";
  lexer.frames.push(frame);
};

// Reads the variable at the `$`. False when BuildKit fails on the line.
const readVariable = (lexer: Lexer): boolean => {
  const start = lexer.at;
  lexer.at += 1;

  if (lexer.line[lexer.at] !== "{") {
    addText(lexer, `$${matchAt(lexer, VARIABLE_NAME_RE)}`, start);

    return true;
  }

  lexer.at += 1;

  if (["", ":", "{", "}"].includes(lexer.line.charAt(lexer.at))) {
    return false;
  }

  const head = `\${${matchAt(lexer, VARIABLE_NAME_RE)}`;
  const modifier = readChar(lexer);

  if (modifier === "}") {
    addText(lexer, `${head}}`, start);

    return true;
  }

  if (modifier === "/") {
    if (lexer.line[lexer.at] === "/") {
      lexer.at += 1;
    }

    openVariableWord(lexer, {
      close: "/",
      doublesEscapes: true,
      keepsEscapes: true,
      start,
      text: `${head}/`,
    });

    return true;
  }

  const isPattern = PATTERN_MODIFIERS.has(modifier);
  const afterColon = modifier === ":" ? readChar(lexer) : "";

  if (
    (modifier !== ":" && !isPattern && !PLAIN_MODIFIERS.has(modifier)) ||
    PATTERN_MODIFIERS.has(afterColon)
  ) {
    return false;
  }

  openVariableWord(lexer, {
    close: "}",
    doublesEscapes: isPattern,
    keepsEscapes: isPattern,
    start,
    text: head + modifier + afterColon,
  });

  return true;
};

const closeFrame = (lexer: Lexer, frame: Frame): void => {
  lexer.at += 1;
  lexer.frames.pop();

  if (frame.close === '"') {
    addProtected(lexer, frame.text + (lexer.raw ? '"' : ""), frame.start);
  } else if (frame.close === "}") {
    addText(lexer, `${frame.text}}`, frame.start);
  } else {
    openVariableWord(lexer, {
      ...frame,
      close: "}",
      doublesEscapes: false,
      text: `${frame.text}/`,
    });
  }
};

const readInDoubleQuotes = (lexer: Lexer, frame: Frame): void => {
  const char = readChar(lexer);

  if (char !== ESCAPE) {
    frame.text += char;
  } else if (QUOTED_ESCAPES.has(lexer.line.charAt(lexer.at))) {
    frame.text += (frame.keepsEscapes ? ESCAPE : "") + readChar(lexer);
  } else {
    const isDoubled =
      frame.keepsEscapes && (!lexer.raw || frame.doublesEscapes);

    frame.text += isDoubled ? ESCAPE + ESCAPE : ESCAPE;
  }
};

// False when BuildKit fails on the line, as the quote never closes.
const readSingleQuotes = (lexer: Lexer, doublesEscapes: boolean): boolean => {
  const start = lexer.at;
  const end = lexer.line.indexOf("'", start + 1);

  if (end === -1) {
    return false;
  }

  const quoted = lexer.line.slice(start + 1, end);

  const text = doublesEscapes
    ? quoted.replaceAll(ESCAPE, ESCAPE + ESCAPE)
    : quoted;

  addProtected(lexer, lexer.raw ? `'${text}'` : text, start);
  lexer.at = end + 1;

  return true;
};

const readUnquoted = (lexer: Lexer): boolean => {
  const { at: start, frames, line, raw } = lexer;
  const frame = frames.at(-1);
  const doublesEscapes = frame?.doublesEscapes ?? false;
  const keepsEscapes = frame?.keepsEscapes ?? raw;

  switch (line[start]) {
    case "'": {
      return readSingleQuotes(lexer, doublesEscapes);
    }

    case '"': {
      lexer.at += 1;
      frames.push({
        close: '"',
        doublesEscapes,
        keepsEscapes,
        start,
        text: raw ? '"' : "",
      });

      return true;
    }

    case "<": {
      // The blanks after `<<` stay in its word, as in `<< EOF`.
      addProtected(lexer, matchAt(lexer, HEREDOC_RE) || readChar(lexer), start);

      return true;
    }

    case ESCAPE: {
      lexer.at += 1;
      addProtected(
        lexer,
        (keepsEscapes ? ESCAPE : "") + readChar(lexer),
        start
      );

      return true;
    }

    default: {
      addText(lexer, readChar(lexer), start);

      return true;
    }
  }
};

// Reads one piece of the line. False when BuildKit fails on the line.
const readNext = (lexer: Lexer): boolean => {
  const char = lexer.line[lexer.at];
  const frame = lexer.frames.at(-1);

  if (frame !== undefined && char === frame.close) {
    closeFrame(lexer, frame);

    return true;
  }

  if (char === "$") {
    return readVariable(lexer);
  }

  if (frame?.close === '"') {
    readInDoubleQuotes(lexer, frame);

    return true;
  }

  return readUnquoted(lexer);
};

/**
 * The words BuildKit's lexer splits a line into, or null where it fails, as on
 * a quote that never closes and on `${V^^}`. With `raw`, quotes and escape
 * characters stay in the words.
 */
export const splitBuildKitWords = (
  line: string,
  raw: boolean
): BuildKitWord[] | null => {
  const lexer: Lexer = {
    at: 0,
    frames: [],
    line,
    raw,
    word: "",
    wordStart: 0,
    words: [],
  };

  while (lexer.at < line.length) {
    if (!readNext(lexer)) {
      return null;
    }
  }

  endWord(lexer);

  return lexer.frames.length === 0 ? lexer.words : null;
};
