import fs from "node:fs";
import path from "node:path";

import { parseDockerfileDirectives } from "../parsers/dockerfile-directives";
import { readInstructions } from "../parsers/dockerfile-parser";
import {
  hasDockerfilePrefix,
  startsDockerfile,
} from "../parsers/dockerfile-start";

const DOCUMENT_EXTENSIONS = new Set([
  "adoc",
  "html",
  "markdown",
  "md",
  "mdx",
  "rst",
  "txt",
]);

// Program source, documents and data. Only the last extension counts, so
// `dockerfile.test.ts` is source and `Dockerfile.web.prod` is not.
const OTHER_FILE_EXTENSIONS = new Set([
  ...DOCUMENT_EXTENSIONS,
  "cfg",
  "conf",
  "diff",
  "env",
  "hcl",
  "ini",
  "json",
  "log",
  "patch",
  "rej",
  "snap",
  "sql",
  "toml",
  "vim",
  "xml",
  "yaml",
  "yml",
  "bash",
  "bat",
  "c",
  "cmd",
  "cjs",
  "cpp",
  "cs",
  "cts",
  "ex",
  "go",
  "java",
  "js",
  "jsx",
  "kt",
  "lua",
  "mjs",
  "mk",
  "mts",
  "nix",
  "php",
  "pl",
  "ps1",
  "py",
  "rb",
  "rs",
  "scala",
  "sh",
  "swift",
  "tf",
  "ts",
  "tsx",
]);

const startsLikeDockerfile = (content: string, file: string): boolean => {
  // No other kind of file names a Dockerfile frontend.
  if (parseDockerfileDirectives(content).syntax !== undefined) {
    return true;
  }

  const [first] = readInstructions(content, file, 1).instructions;

  return first !== undefined && startsDockerfile(first);
};

// `This image` and `Run it` start with one capital letter, and a script such as
// Thai has no capitals. A keyword is written RUN or run.
const SENTENCE_RE = /^\s*(?:\p{Lu}(?!\p{Lu})|\p{Lo})/u;

const countSentences = (texts: string[]): number =>
  texts.filter((text) => SENTENCE_RE.test(text)).length;

// A document may start with a line like `FROM alpine` too. Below it stand more
// sentences than instructions. A Dockerfile with a mistake in it has to stay in
// the scan, which reports the line.
const isMostlyProse = (content: string, file: string): boolean => {
  const { instructions, unknownLines } = readInstructions(content, file);
  const below = instructions.slice(1).map(({ raw }) => raw);
  const unknown = countSentences(unknownLines.map(({ text }) => text));

  // `Run it with docker.` reads as an instruction.
  const known = countSentences(below);

  return unknown > 0 && unknown + known > below.length - known;
};

const isDockerfileText = (
  content: string,
  file: string,
  extension: string
): boolean =>
  startsLikeDockerfile(content, file) &&
  !(DOCUMENT_EXTENSIONS.has(extension) && isMostlyProse(content, file));

/**
 * True for program source, a document or a data file named like a Dockerfile,
 * such as `dockerfile.go`, `dockerfile.md` or the workflow `dockerfile.yml`.
 * The name cannot decide alone, since `Dockerfile.go` is often a real
 * Dockerfile for a Go service.
 */
export const isSourceOrDocument = (file: string): boolean => {
  const extension = path.extname(file).slice(1).toLowerCase();

  if (!hasDockerfilePrefix(file) || !OTHER_FILE_EXTENSIONS.has(extension)) {
    return false;
  }

  try {
    // A link may leave the scanned directory and a FIFO would block the read.
    // The scan has its own checks for both, so they are left to it.
    // Synchronous reads keep one file open at a time.
    return (
      fs.lstatSync(file).isFile() &&
      !isDockerfileText(fs.readFileSync(file, "utf-8"), file, extension)
    );
  } catch {
    // The scan reads the file again and reports why it could not.
    return false;
  }
};
