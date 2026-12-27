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

interface FollowedPath {
  // Why the links could not be followed, such as ENOENT for a link to nothing
  // and ELOOP for one that leads back to itself. Null when they could.
  code: string | null;
  // The path itself, or the nearest folder above it that exists.
  existing: string;
  // `existing` with its links followed.
  real: string | null;
}

/** Follows every link on the way to `target`, which may not exist yet. */
export const followLinks = async (target: string): Promise<FollowedPath> => {
  const existing = await nearestExistingPath(target);

  try {
    return { code: null, existing, real: await fs.realpath(existing) };
  } catch (error: unknown) {
    const code =
      error instanceof Error && "code" in error ? String(error.code) : "";

    return { code, existing, real: null };
  }
};

export const isInside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);

  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

// Whether a write to `target`, which may not exist yet, lands inside `root`
// once every symlink is followed. A dangling link counts as outside, because
// a write would create its target wherever that is. `root` must exist.
export const isWriteContained = async (
  root: string,
  target: string
): Promise<boolean> => {
  // The root itself may sit behind a link, such as macOS's /var.
  const [{ real: realRoot }, { real: realTarget }] = await Promise.all([
    followLinks(root),
    followLinks(target),
  ]);

  return (
    realRoot !== null && realTarget !== null && isInside(realRoot, realTarget)
  );
};
