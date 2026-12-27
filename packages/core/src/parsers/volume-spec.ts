import { fillSplitDefaults } from "./compose-host-variables";

// `[SOURCE:]TARGET[:MODE]`, where a `${VAR:-default}` source has its own colon.
const splitShortSyntax = (spec: string): string[] => {
  if (!spec.includes("{")) {
    return spec.split(":");
  }

  const parts: string[] = [];
  let depth = 0;
  let current = "";

  for (const char of spec) {
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth = Math.max(0, depth - 1);
    }

    if (char === ":" && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }

    current += char;
  }

  parts.push(current);

  return parts;
};

// Windows drive-letter paths also carry a colon; `C:\data:/data` splits into
// `C`, `\data`, `/data`, so re-join a lone drive letter with what follows.
const DRIVE_LETTER = /^[A-Za-z]$/u;

const joinDriveLetter = (parts: string[]): string[] => {
  const [first, second, ...rest] = parts;

  if (
    first !== undefined &&
    second !== undefined &&
    DRIVE_LETTER.test(first) &&
    /^[\\/]/u.test(second)
  ) {
    return [`${first}:${second}`, ...rest];
  }

  return parts;
};

/** The parts of a short-syntax volume, `[SOURCE:]TARGET[:MODE]`. */
export const splitVolumeSpec = (spec: string): string[] =>
  joinDriveLetter(splitShortSyntax(fillSplitDefaults(spec)));
