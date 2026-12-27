import readline from "node:readline";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";

const INTERRUPT = "\u0003";
const PASTE_START = "\u001B[200~";
const PASTE_END = "\u001B[201~";

// The end of `text` that may be the start of `mark`, cut off by the read.
const startOfMark = (text: string, mark: string): string => {
  for (let length = mark.length - 1; length > 0; length -= 1) {
    if (text.endsWith(mark.slice(0, length))) {
      return mark.slice(0, length);
    }
  }

  return "";
};

// Returns a function that takes each read from the terminal and gives back
// what was typed. Pasted text comes between marks and is left out.
const createPasteFilter = (): ((text: string) => string) => {
  let pasting = false;
  let held = "";

  return (read) => {
    // A terminal that never closes a paste must not lock the person in.
    if (pasting && read === INTERRUPT) {
      return read;
    }

    let text = held + read;
    let typed = "";
    let mark = pasting ? PASTE_END : PASTE_START;
    let at = text.indexOf(mark);

    while (at !== -1) {
      typed += pasting ? "" : text.slice(0, at);
      text = text.slice(at + mark.length);
      pasting = !pasting;
      mark = pasting ? PASTE_END : PASTE_START;
      at = text.indexOf(mark);
    }

    held = startOfMark(text, mark);

    return pasting ? typed : typed + text.slice(0, text.length - held.length);
  };
};

interface TypedInput {
  // Emits "keypress" for each typed key, and "end" once the input is over.
  readonly keys: PassThrough;
  readonly stop: () => void;
}

/**
 * Reads the keys typed on `input`. The marks of a paste are taken out before
 * the keys are parsed, because Node's parser misses a mark that comes right
 * after a press of Escape.
 */
export const readTypedInput = (input: NodeJS.ReadableStream): TypedInput => {
  const keys = new PassThrough();
  const decoder = new StringDecoder("utf-8");
  const typedPart = createPasteFilter();

  const read = (chunk: Buffer | string): void => {
    const typed = typedPart(decoder.write(chunk));

    if (typed !== "") {
      keys.write(typed);
    }
  };

  const end = (): void => {
    keys.end();
  };

  readline.emitKeypressEvents(keys);
  input.on("data", read);

  for (const event of ["close", "end", "error"]) {
    input.on(event, end);
  }

  return {
    keys,
    stop: () => {
      input.removeListener("data", read);

      for (const event of ["close", "end", "error"]) {
        input.removeListener(event, end);
      }
    },
  };
};
