import fs from "node:fs/promises";
import path from "node:path";

// `lstat` sees a dangling link, which `access` and `stat` report as missing.
const nearestExistingPath = async (target: string): Promise<string> => {
  try {
    await fs.lstat(target);

    return target;
  } catch {
    return await nearestExistingPath(path.dirname(target));
  }
};

// Whether a write to `target`, which may not exist yet, lands inside `root`
// once every symlink is followed. A dangling link counts as outside, because
// a write would create its target wherever that is. `root` must exist.
export const isWriteContained = async (
  root: string,
  target: string
): Promise<boolean> => {
  const existing = await nearestExistingPath(target);

  try {
    // The root itself may sit behind a link, such as macOS's /var.
    const [realRoot, realTarget] = await Promise.all([
      fs.realpath(root),
      fs.realpath(existing),
    ]);

    const relative = path.relative(realRoot, realTarget);

    return (
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  } catch {
    return false;
  }
};
