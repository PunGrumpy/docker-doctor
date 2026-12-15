import { parseExecForm } from "./exec-form";
import { scanWords } from "./shell-words";

export interface CopyArgs {
  flags: string[];
  operands: string[];
}

export interface AddArgs {
  /** BuildKit verifies a download when ADD has a non-empty `--checksum=`. */
  hasChecksum: boolean;
  /**
   * Every operand before the destination, as BuildKit reads it once quotes
   * are removed. Empty when ADD has fewer than two operands.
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

export const parseAddArgs = (args: string): AddArgs => {
  const { flags, operands } = parseCopyArgs(args);

  return {
    hasChecksum: flags.some(
      (flag) => flag.startsWith("--checksum=") && flag !== "--checksum="
    ),
    sources: operands.slice(0, -1),
  };
};

// BuildKit clones `git@host:path`, and an http(s) URL only when its path ends
// in `.git`. It fetches any other URL as a plain file.
const GIT_REMOTE = /^(?:git@[\w.-]+:|https?:\/\/[^/]+\/.*\.git$)/u;

const FULL_COMMIT = /^(?:[\da-f]{40}|[\da-f]{64})$/u;
const HEX = /^[\da-f]+$/iu;

/** Whether the URL itself names the commit that BuildKit must check out. */
export const isPinnedGitSource = (source: string): boolean => {
  const [url, fragment = ""] = source.split("#", 2);
  const [remote, query = ""] = url.split("?", 2);

  if (!GIT_REMOTE.test(remote)) {
    return false;
  }

  const [ref] = fragment.split(":", 1);
  const params = new URLSearchParams(query);
  const checksum = params.get("checksum") ?? params.get("commit") ?? "";

  // BuildKit fails the build unless the checksum is hex, and accepts a short
  // one. So a variable here holds a commit in any build that passes.
  return FULL_COMMIT.test(ref) || HEX.test(checksum) || checksum.includes("$");
};
