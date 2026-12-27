// The input ended, or the terminal cannot take part. Nobody answered, so no
// caller may act as if somebody had.
export class PromptClosedError extends Error {
  override readonly name = "PromptClosedError";
}
