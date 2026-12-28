export const HIDE_CURSOR = "\u001B[?25l";
export const SHOW_CURSOR = "\u001B[?25h";
export const CLEAR_TO_LINE_END = "\u001B[K";
export const CLEAR_TO_SCREEN_END = "\u001B[J";

// The terminal then puts marks around pasted text, so a paste can be told
// from typing.
export const MARK_PASTES = "\u001B[?2004h";
export const STOP_MARKING_PASTES = "\u001B[?2004l";

// The terminal answers with `ESC [ row ; column R`, after everything it has
// sent before.
export const ASK_CURSOR_POSITION = "\u001B[6n";

export const cursorUp = (lines: number): string => `\u001B[${lines}A`;

export const cursorTo = (row: number, column: number): string =>
  `\u001B[${row};${column}H`;

export const SAVE_CURSOR = "\u001B7";
export const RESTORE_CURSOR = "\u001B8";
