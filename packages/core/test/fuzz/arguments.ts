const WHOLE_NUMBER_RE = /^\d+$/u;

/** An argument such as a seed. `Number` takes `10_000` for no number at all. */
export const readWholeNumber = (text: string): number => {
  if (!WHOLE_NUMBER_RE.test(text)) {
    throw new Error(`${JSON.stringify(text)} is not a whole number`);
  }

  return Number(text);
};
