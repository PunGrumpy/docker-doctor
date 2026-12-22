import path from "node:path";

import type { DockerfileInstruction } from "../types/index";

const DOCKERFILE_PREFIX = "dockerfile.";

export const DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  "adoc",
  "html",
  "markdown",
  "md",
  "mdx",
  "rst",
  "txt",
]);

// `arg = 1` is an assignment in another language, not an ARG.
const ARG_ARGS_RE = /^[^=\s]/u;

const FROM_ARGS_RE = /^(?:--\S+\s+)*(?!--)\S+(?:\s+as\s+\S+)?$/iu;

/** True for a valid FROM or ARG. Every Dockerfile starts with one of them. */
export const startsDockerfile = ({
  args,
  instruction,
}: DockerfileInstruction): boolean =>
  (instruction === "ARG" && ARG_ARGS_RE.test(args)) ||
  (instruction === "FROM" && FROM_ARGS_RE.test(args));

// FROM or ARG with its letters swapped, doubled or left out, or with an S. The
// image needs a tag or a path and the argument a default, since `FORM action`
// and `FOR building:` are lines of another file.
const MISSPELLED_FROM_RE =
  /^[FROM]{2,6}S?\s+[^\s:/@]+[:/@]\S+(?:\s+[Aa][Ss]\s+\S+)?$/u;

const MISSPELLED_ARG_RE = /^[ARG]{2,5}S?\s+\w+=/u;

/** True for a line like `FRMO node:22` or `AG BASE=node`. */
export const looksMisspelled = (line: string): boolean =>
  MISSPELLED_FROM_RE.test(line) || MISSPELLED_ARG_RE.test(line);

/**
 * True for a name like `Dockerfile.web`. A file with such a name may be no
 * Dockerfile, as `dockerfile.conf` is none.
 */
export const hasDockerfilePrefix = (file: string): boolean =>
  path.basename(file).toLowerCase().startsWith(DOCKERFILE_PREFIX);

export const extensionOf = (file: string): string =>
  path.extname(file).slice(1).toLowerCase();

/** True for a name like `Dockerfile.md`. Such a file may quote a Dockerfile. */
export const isDocument = (file: string): boolean =>
  DOCUMENT_EXTENSIONS.has(extensionOf(file));
