import { parseExecForm } from "./exec-form";
import { scanWords } from "./shell-words";

export interface CopyArgs {
  flags: string[];
  operands: string[];
}

export interface AddArgs {
  /** What `--checksum=` holds, or undefined without the flag. */
  checksum: string | undefined;
  /**
   * Every operand before the destination, with its quotes and variables. Empty
   * when ADD has fewer than two operands.
   */
  sources: string[];
}

/**
 * Splits COPY or ADD arguments into leading flags and operands. BuildKit
 * passes each source through `shlex.ProcessWord` before it uses it
 * (`dispatch` in frontend/dockerfile/dockerfile2llb/convert.go calls
 * `SourcesAndDest.Expand` in frontend/dockerfile/instructions/commands.go),
 * so `ADD "https://x/y" /d` downloads the URL. The JSON array form
 * `ADD ["https://x/y", "/d"]` lists the same sources as strings.
 */
export const parseCopyArgs = (args: string): CopyArgs => {
  const { words: flags, end } = scanWords(args, "flags");
  const rest = args.slice(end).trim();

  return {
    flags,
    operands: parseExecForm(rest) ?? scanWords(rest, "dockerfile").words,
  };
};

const CHECKSUM_FLAG = "--checksum=";
const BLANKS_RE = /\s+/u;

/**
 * The words of an ADD before BuildKit expands them. It splits the operands at
 * each blank, quoted or not.
 */
export const parseAddArgs = (args: string): AddArgs => {
  const { words: flags, end } = scanWords(args, "flags");
  const rest = args.slice(end).trim();
  const operands = parseExecForm(rest) ?? rest.split(BLANKS_RE);

  return {
    checksum: flags
      .find((flag) => flag.startsWith(CHECKSUM_FLAG))
      ?.slice(CHECKSUM_FLAG.length),
    sources: operands.slice(0, -1),
  };
};

const GIT_URL = /^(?:git|ssh):\/\//iu;
const GIT_ADDRESS = /^[\w-]+@[\w.-]+:/u;
const HTTP_PATH = /^https?:\/\/[^/]+\//iu;

// Whether BuildKit clones it (`ParseGitRef` in its frontend/dockerfile/
// dfgitutil), given the source without its query and fragment. It takes the
// scheme in any case, and an http(s) URL only when its path ends in `.git`.
const isGitRemote = (remote: string): boolean =>
  GIT_URL.test(remote) ||
  GIT_ADDRESS.test(remote) ||
  (remote.endsWith(".git") && HTTP_PATH.test(remote));

// What BuildKit downloads as a plain file, if it does not clone it.
const HTTP_SOURCE = /^https?:\/\//u;

/** Whether ADD fetches the source. Anything else is a path in the context. */
export const isRemoteSource = (source: string): boolean =>
  HTTP_SOURCE.test(source) || isGitRemote(source.split(/[?#]/u, 1)[0]);

const FULL_COMMIT = /^(?:[\da-f]{40}|[\da-f]{64})$/u;
const HEX = /^[\da-f]+$/iu;

/** Whether the URL itself names the commit that BuildKit must check out. */
export const isPinnedGitSource = (source: string): boolean => {
  const [url, fragment = ""] = source.split("#", 2);
  const [remote, query = ""] = url.split("?", 2);

  if (!isGitRemote(remote)) {
    return false;
  }

  const [ref] = fragment.split(":", 1);
  const params = new URLSearchParams(query);
  const checksum = params.get("checksum") ?? params.get("commit") ?? "";

  // BuildKit fails the build unless the checksum is hex, and accepts a short
  // one. So a variable here holds a commit in any build that passes.
  return FULL_COMMIT.test(ref) || HEX.test(checksum) || checksum.includes("$");
};
