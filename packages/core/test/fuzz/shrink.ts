import type { FuzzInput } from "./scan";
import { keepExposedCanaries } from "./secrets";

type Accepts = (input: FuzzInput) => boolean;

// Lines, then words, then characters.
const SPLITTERS = [/(?<=\n)/u, /(?<=\w)(?!\w)|(?<!\w)/u, /(?=.)/su];

/** Zeller's ddmin, over the pieces the text splits into. */
const removePieces = (
  text: string,
  splitter: RegExp,
  accepts: (candidate: string) => boolean
): void => {
  let kept = text.split(splitter);
  let size = Math.ceil(kept.length / 2);

  while (size > 0 && kept.length > 0) {
    let removed = false;

    for (let start = 0; start < kept.length;) {
      const candidate = kept.toSpliced(start, size);

      if (accepts(candidate.join(""))) {
        kept = candidate;
        removed = true;
      } else {
        start += size;
      }
    }

    size = removed && size === 1 ? 1 : Math.floor(size / 2);
  }
};

/** The smallest input found that `accepts` still takes. */
export const shrink = (input: FuzzInput, accepts: Accepts): FuzzInput => {
  let smallest = input;
  const tried = new Set<string>();

  const attempt = (content: string): boolean => {
    if (tried.has(content)) {
      return false;
    }

    tried.add(content);

    const candidate = keepExposedCanaries({ ...input, content });
    const isAccepted = accepts(candidate);

    if (isAccepted) {
      smallest = candidate;
    }

    return isAccepted;
  };

  let previousLength = Number.POSITIVE_INFINITY;

  while (smallest.content.length < previousLength) {
    previousLength = smallest.content.length;

    for (const splitter of SPLITTERS) {
      removePieces(smallest.content, splitter, attempt);
    }
  }

  return smallest;
};
