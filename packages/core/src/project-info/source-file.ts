import fs from "node:fs";

import {
  DEFAULT_ESCAPE,
  getEscapeCharacter,
  parseDockerfileDirectives,
} from "../parsers/dockerfile-directives";
import { readInstructions } from "../parsers/dockerfile-parser";
import {
  DOCUMENT_EXTENSIONS,
  extensionOf,
  hasDockerfilePrefix,
  startsDockerfile,
} from "../parsers/dockerfile-start";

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

// Whether a directive is valid is for the scan to say, once the file is known
// to be a Dockerfile.
const escapeCharacterOf = (content: string, file: string): string => {
  try {
    return getEscapeCharacter(content, file);
  } catch {
    return DEFAULT_ESCAPE;
  }
};

const startsLikeDockerfile = (content: string, file: string): boolean => {
  // The image of a frontend has a `/` in its name. `# syntax=bash` in a script
  // is a hint for an editor.
  if (parseDockerfileDirectives(content).syntax?.value.includes("/") === true) {
    return true;
  }

  const [first] = readInstructions(
    content,
    file,
    escapeCharacterOf(content, file),
    1
  ).instructions;

  return first !== undefined && startsDockerfile(first);
};

/**
 * True for program source, a document or a data file named like a Dockerfile,
 * such as `dockerfile.go`, `dockerfile.md` or the workflow `dockerfile.yml`.
 * The name cannot decide alone, since `Dockerfile.go` is often a real
 * Dockerfile for a Go service.
 */
export const isSourceOrDocument = (file: string): boolean => {
  if (
    !hasDockerfilePrefix(file) ||
    !OTHER_FILE_EXTENSIONS.has(extensionOf(file))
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
