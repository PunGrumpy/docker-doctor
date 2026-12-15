import fs from "node:fs";
import path from "node:path";

import { getEscapeCharacter } from "../parsers/dockerfile-directives";
import { parseDockerfile } from "../parsers/dockerfile-parser";

const SOURCE_EXTENSIONS = new Set([
  "bash",
  "c",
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
  "mts",
  "php",
  "pl",
  "py",
  "rb",
  "rs",
  "scala",
  "sh",
  "swift",
  "ts",
  "tsx",
]);

const DOCKERFILE_PREFIX = "dockerfile.";
const FIRST_KEYWORD_RE = /^(?:arg|from)\b/iu;

// `arg = 1` is an assignment in another language, not an ARG.
const ARG_ARGS_RE = /^[^=\s]/u;
const FROM_ARGS_RE = /^(?:--\S+\s+)*(?!--)\S+(?:\s+as\s+\S+)?$/iu;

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

  if (first === undefined) {
    return false;
  }

  return first.instruction === "ARG"
    ? ARG_ARGS_RE.test(first.args)
    : FROM_ARGS_RE.test(first.args);
};

/**
 * True for program source such as `dockerfile.go`. The name cannot decide
 * alone, since `Dockerfile.go` is often a real Dockerfile for a Go service.
 */
export const isProgramSource = (file: string): boolean => {
  const base = path.basename(file).toLowerCase();

  if (
    !base.startsWith(DOCKERFILE_PREFIX) ||
    !SOURCE_EXTENSIONS.has(base.slice(DOCKERFILE_PREFIX.length))
  ) {
    return false;
  }

  try {
    // A link may leave the scanned directory and a FIFO would block the read.
    // The scan has its own checks for both, so they are left to it.
    // Synchronous reads keep one file open at a time.
    return (
      fs.lstatSync(file).isFile() &&
      !startsLikeDockerfile(fs.readFileSync(file, "utf-8"), file)
    );
  } catch {
    // The scan reads the file again and reports why it could not.
    return false;
  }
};
