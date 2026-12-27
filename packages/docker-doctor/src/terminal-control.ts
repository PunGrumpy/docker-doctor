export const HIDE_CURSOR = "\u001B[?25l";
export const SHOW_CURSOR = "\u001B[?25h";
export const CLEAR_TO_LINE_END = "\u001B[K";
export const CLEAR_TO_SCREEN_END = "\u001B[J";

// The terminal then puts marks around pasted text, so a paste can be told
// from typing.
export const MARK_PASTES = "\u001B[?2004h";
export const STOP_MARKING_PASTES = "\u001B[?2004l";

export const cursorUp = (lines: number): string => `\u001B[${lines}A`;
