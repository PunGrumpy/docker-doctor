import path from "node:path";

import type { DockerfileInstruction } from "../types/index";

const DOCKERFILE_PREFIX = "dockerfile.";

// `arg = 1` is an assignment in another language, not an ARG.
const ARG_ARGS_RE = /^[^=\s]/u;

// A `--` alone ends the flags.
const FROM_ARGS_RE = /^(?:--\S+\s+)*(?:--\s+)?(?!--)\S+(?:\s+as\s+\S+)?$/iu;

/** True for a valid FROM or ARG. Every Dockerfile starts with one of them. */
export const startsDockerfile = ({
  args,
  instruction,
}: DockerfileInstruction): boolean =>
  (instruction === "ARG" && ARG_ARGS_RE.test(args)) ||
  (instruction === "FROM" && FROM_ARGS_RE.test(args));

/**
 * True for a name like `Dockerfile.web`. A file with such a name may be no
 * Dockerfile, as `dockerfile.conf` is none.
 */
export const hasDockerfilePrefix = (file: string): boolean =>
  path.basename(file).toLowerCase().startsWith(DOCKERFILE_PREFIX);
