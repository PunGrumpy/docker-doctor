import { TextMemo } from "../text";
import type { Diagnostic } from "../types/index";

// No text uses this one: Unicode keeps it for the program that reads the text.
export const MARK_SIGN = "\uFFFF";
const MARK_RE = /\uFFFF\d+\uFFFF/gu;

// More than the files of one scan hold, so a scan does not start over.
export const MEMO_LIMIT = 16_000_000;

const numbers = new TextMemo<number>(MEMO_LIMIT);

// The count goes on when the memo starts over, so two texts never share a number.
const count = { next: 0 };

const takeNumber = (): number => {
  count.next += 1;

  return count.next;
};

/**
 * What a text of the scanned file shows, with a number behind it that is the same for
 * the same text. `createDiagnostic` takes the numbers out again.
 */
export const markHidden = (shown: string, text: string): string => {
  if (shown === text) {
    return shown;
  }

  return shown + MARK_SIGN + numbers.get(text, takeNumber) + MARK_SIGN;
};

export const withoutMarks = (text: string): string =>
  text.replaceAll(MARK_RE, "");

// Kept beside the findings, because a finding is printed and this is not.
const identities = new WeakMap<Diagnostic, string>();

/** Its message, which also tells apart two texts that are hidden the same way. */
export const identityOf = (diagnostic: Diagnostic): string =>
  identities.get(diagnostic) ?? diagnostic.message;

export const withIdentity = <T extends Diagnostic>(
  diagnostic: T,
  identity: string
): T => {
  if (identity.includes(MARK_SIGN)) {
    identities.set(diagnostic, identity);
  }

  return diagnostic;
};

/** A copy of a finding is the same finding. */
export const copyFinding = <T extends Diagnostic, Changes extends object>(
  diagnostic: T,
  changes: Changes
): T & Changes =>
  withIdentity({ ...diagnostic, ...changes }, identityOf(diagnostic));
