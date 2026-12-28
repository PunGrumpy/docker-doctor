const WHOLE_NUMBER_RE = /^\d+$/u;

/** An argument such as a seed. `Number` takes `10_000` for no number at all. */
export const readWholeNumber = (text: string): number => {
  const number = Number(text);

  if (!WHOLE_NUMBER_RE.test(text) || !Number.isSafeInteger(number)) {
    throw new Error(`${JSON.stringify(text)} is not a whole number below 2^53`);
  }

  return number;
};
