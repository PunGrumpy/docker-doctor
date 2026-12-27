import { spyOn } from "bun:test";
import fs from "node:fs";

class RefusedRenameError extends Error {
  readonly code = "EXDEV";
  override readonly name = "RefusedRenameError";
}

/**
 * Makes every rename of `directory` fail, as for one from a lower image layer
 * in a container. The returned function ends that.
 */
export const pinDirectory = (directory: string): (() => void) => {
  const { renameSync } = fs;

  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (from === directory) {
      throw new RefusedRenameError("EXDEV: cross-device link not permitted");
    }

    renameSync(from, to);
  });

  return () => {
    spy.mockRestore();
  };
};
