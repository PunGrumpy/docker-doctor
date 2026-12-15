import { parseExecForm } from "./exec-form";
import { scanWords } from "./shell-words";

export interface CopyArgs {
  flags: string[];
  operands: string[];
}

export interface AddArgs {
  /** BuildKit verifies a download when ADD has `--checksum=`. */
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
    hasChecksum: flags.some((flag) => flag.startsWith("--checksum=")),
    sources: operands.slice(0, -1),
  };
};
