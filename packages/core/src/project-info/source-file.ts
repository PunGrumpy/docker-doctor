import fs from "node:fs";
import path from "node:path";

import { getEscapeCharacter } from "../parsers/dockerfile-directives";
import {
  hasUnknownInstruction,
  parseDockerfile,
} from "../parsers/dockerfile-parser";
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

const FIRST_KEYWORD_RE = /^(?:arg|from)\b/iu;

const isCodeLine = (line: string): boolean => {
  const trimmed = line.trim();

  return trimmed !== "" && !trimmed.startsWith("#");
};

// Only the first instruction is parsed, so a broken heredoc further down
// stays an error for the scan to report.
const startsLikeDockerfile = (content: string, file: string): boolean => {
  const lines = content.split(/\r?\n/u);
  const firstLine = lines.find(isCodeLine)?.trim() ?? "";

  if (!FIRST_KEYWORD_RE.test(firstLine)) {
    return false;
  }

  const escapeCharacter = getEscapeCharacter(content, file);

  const lastIndex = lines.findIndex(
    (line) => isCodeLine(line) && !line.trim().endsWith(escapeCharacter)
  );

  const head = lastIndex === -1 ? lines : lines.slice(0, lastIndex + 1);
  const first = parseDockerfile(head.join("\n")).at(0);

  return first !== undefined && startsDockerfile(first);
};

// A document may start with a line like `FROM alpine` too. A line of prose
// further down tells it from a Dockerfile.
const isDockerfileText = (
  content: string,
  file: string,
  extension: string
): boolean =>
  startsLikeDockerfile(content, file) &&
  !(DOCUMENT_EXTENSIONS.has(extension) && hasUnknownInstruction(content, file));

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
