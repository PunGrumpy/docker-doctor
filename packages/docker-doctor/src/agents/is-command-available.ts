import fs from "node:fs";
import path from "node:path";

const WINDOWS_EXTENSIONS = [".exe", ".cmd", ".bat"];

const isExecutableFile = (filePath: string): boolean => {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);

    return true;
  } catch {
    return false;
  }
};

/** Where PATH has the command, or null. */
export const findCommand = (command: string): string | null => {
  const pathValue = process.env.PATH ?? "";
  const extensions = process.platform === "win32" ? WINDOWS_EXTENSIONS : [""];

  for (const dir of pathValue.split(path.delimiter)) {
    if (dir === "") {
      continue;
    }

    for (const extension of extensions) {
      const file = path.join(dir, command + extension);

      if (isExecutableFile(file)) {
        return file;
      }
    }
  }

  return null;
};

export const isCommandAvailable = (command: string): boolean =>
  findCommand(command) !== null;
