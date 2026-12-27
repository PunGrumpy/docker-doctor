import fs from "node:fs/promises";
import path from "node:path";

import { isWriteContained } from "./contained-path";
import { swapFile } from "./replace-atomically";

export const WORKFLOW_RELATIVE_PATH = ".github/workflows/docker-doctor.yml";

type ScaffoldStatus = "created" | "kept" | "updated";

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    await fs.access(filePath);

    return true;
  } catch {
    return false;
  }
};

const selfAndAncestors = (dir: string): string[] => {
  const dirs = [dir];
  let parent = path.dirname(dir);

  while (parent !== dirs.at(-1)) {
    dirs.push(parent);
    parent = path.dirname(parent);
  }

  return dirs;
};

// The root of the repository that contains `dir`, which is the nearest
// directory with a `.git` entry. `.git` is a directory in a normal clone and
// a file in a worktree or submodule. Null when `dir` is not inside a
// repository.
export const findRepositoryRoot = async (
  dir: string
): Promise<string | null> => {
  const candidates = selfAndAncestors(dir);

  const hasGit = await Promise.all(
    candidates.map(
      async (candidate) => await fileExists(path.join(candidate, ".git"))
    )
  );

  const nearest = hasGit.indexOf(true);

  return nearest === -1 ? null : candidates[nearest];
};

// Writes the PR workflow for the scanned directory, not the process cwd,
// which can be a different repository. It never replaces an existing
// workflow without consent. GitHub only runs workflows from the repository
// root, so a scan of a subdirectory writes the workflow at that root and
// passes the subdirectory as the action's `directory` input.
export const scaffoldActionWorkflow = async (options: {
  actionRef: string;
  confirmOverwrite: () => Promise<boolean>;
  rootDir: string;
}): Promise<ScaffoldStatus> => {
  const repositoryRoot =
    (await findRepositoryRoot(options.rootDir)) ?? options.rootDir;

  const scanDirectory = path
    .relative(repositoryRoot, options.rootDir)
    .split(path.sep)
    .join("/");

  // A JSON string is a valid YAML double-quoted scalar, whatever the path
  // contains.
  const directoryInput =
    scanDirectory === ""
      ? ""
      : `        with:\n          directory: ${JSON.stringify(scanDirectory)}\n`;

  const workflowPath = path.join(repositoryRoot, WORKFLOW_RELATIVE_PATH);

  if (!(await isWriteContained(repositoryRoot, workflowPath))) {
    throw new Error(
      `${WORKFLOW_RELATIVE_PATH} points outside the project or to a missing file, so it was not written`
    );
  }

  const existing = await fileExists(workflowPath);

  if (existing && !(await options.confirmOverwrite())) {
    return "kept";
  }

  // Without the concurrency group, a run for an older push that finishes
  // last overwrites the sticky comment with a stale result. The checkout
  // drops the token because the scan runs code fetched at run time.
  const workflowYaml = `name: Docker Doctor
on:
  pull_request:
permissions:
  contents: read
  pull-requests: write
  issues: write
  statuses: write
concurrency:
  group: docker-doctor-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true
jobs:
  docker-doctor:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: ${options.actionRef}
${directoryInput}`;

  if (!(await swapFile(workflowPath, workflowYaml))) {
    // A failure here can leave the file cut short.
    await fs.writeFile(workflowPath, workflowYaml, "utf-8");
  }

  return existing ? "updated" : "created";
};
