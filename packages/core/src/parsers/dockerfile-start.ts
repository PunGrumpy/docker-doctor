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

// What a slip makes of the two keywords: a letter left out or doubled, two
// letters swapped, or an S at the end. `FOR` and `OR` are further away.
const MISSPELLED_FROM = new Set([
  "FFROM",
  "FOM",
  "FORM",
  "FRM",
  "FRMO",
  "FRO",
  "FROMM",
  "FROMS",
  "FROOM",
  "FRROM",
  "RFOM",
  "ROM",
]);

const MISSPELLED_ARG = new Set([
  "AARG",
  "AG",
  "AGR",
  "AR",
  "ARGG",
  "ARGS",
  "ARRG",
  "RAG",
  "RG",
]);

// The image needs a tag or a path, since `FORM action` is a line of another
// file.
const IMAGE_ARGS_RE = /^(?:--\S+\s+)*[^\s:/@]+[:/@]\S+(?:\s+[Aa][Ss]\s+\S+)?$/u;

const DEFAULT_ARGS_RE = /^\w+=/u;

/** True for a line like `FRMO node:22` or `AG BASE=node`. */
export const looksMisspelled = (line: string): boolean => {
  const [word = ""] = line.split(/\s/u, 1);
  const args = line.slice(word.length).trim();

  return (
    (MISSPELLED_FROM.has(word) && IMAGE_ARGS_RE.test(args)) ||
    (MISSPELLED_ARG.has(word) && DEFAULT_ARGS_RE.test(args))
  );
};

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
