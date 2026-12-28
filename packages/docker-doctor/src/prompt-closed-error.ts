/**
 * No question can be answered any more: the input ended, or the terminal
 * cannot take part. Nobody answered, so no caller may act as if somebody had.
 */
export class PromptClosedError extends Error {
  override readonly name = "PromptClosedError";
  // One line for the person, or null when they ended it themselves.
  readonly notice: string | null;

  constructor(notice: string | null) {
    super(notice ?? "The input ended.");
    this.notice = notice;
  }
}
