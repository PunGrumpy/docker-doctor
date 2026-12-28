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

// Windows drive-letter paths also carry a colon; `C:\data:D:\app` splits into
// `C`, `\data`, `D`, `\app`, so re-join a lone drive letter with what follows.
const DRIVE_LETTER = /^[A-Za-z]$/u;

const joinDriveLetters = (parts: string[]): string[] => {
  const joined: string[] = [];

  for (const part of parts) {
    const drive = joined.at(-1) ?? "";

    if (DRIVE_LETTER.test(drive) && /^[\\/]/u.test(part)) {
      joined[joined.length - 1] = `${drive}:${part}`;
    } else {
      joined.push(part);
    }
  }

  return joined;
};

/** The parts of a short-syntax volume, `[SOURCE:]TARGET[:MODE]`. */
export const splitVolumeSpec = (spec: string): string[] =>
  joinDriveLetters(splitShortSyntax(spec));
