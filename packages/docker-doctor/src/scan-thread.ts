import path from "node:path";
import { Worker } from "node:worker_threads";

import type { ProjectInfo } from "@docker-doctor/core";
import { allRules } from "@docker-doctor/core";

import type { ScanEvents, ScanRequest, ScanResult } from "./scan-project";

export type ScanMessage =
  | { kind: "project"; project: ProjectInfo }
  | { kind: "result"; result: ScanResult }
  | { kind: "status"; text: string }
  | { kind: "warning"; text: string };

// The build puts the worker in a file of its own beside this one.
const WORKER_URL = import.meta.filename.endsWith(".ts")
  ? new URL("scan-worker.ts", import.meta.url)
  : new URL("scan-worker.mjs", import.meta.url);

// A config is code. Its rules can be a module, a proxy or an object of a class,
// and a thread gets those without their settings or not at all.
const toPlainData = ({
  ignoreFiles,
  rules,
  ...request
}: ScanRequest): ScanRequest => ({
  ...request,
  ignoreFiles: ignoreFiles && [...ignoreFiles],
  rules:
    rules && Object.fromEntries(allRules.map(({ key }) => [key, rules[key]])),
});

// Node starts no thread while the current directory is one that was deleted. A
// request names its files by absolute paths, so any other directory will do.
const leaveDeletedDirectory = (rootDir: string): void => {
  try {
    process.cwd();
  } catch {
    process.chdir(path.parse(rootDir).root);
  }
};

/**
 * Scans in a thread of its own. The rules can run for seconds without a pause,
 * also on a single file, and Node handles a signal only when the main thread
 * is idle.
 */
export const scanInThread = async (
  request: ScanRequest,
  { onProject, onStatus, onWarning }: ScanEvents
): Promise<ScanResult> => {
  leaveDeletedDirectory(request.rootDir);

  const scan = Promise.withResolvers<ScanResult>();
  const worker = new Worker(WORKER_URL);

  worker.on("message", (message: ScanMessage) => {
    switch (message.kind) {
      case "project": {
        onProject(message.project);
        break;
      }

      case "result": {
        scan.resolve(message.result);
        break;
      }

      case "status": {
        onStatus(message.text);
        break;
      }

      case "warning": {
        onWarning(message.text);
        break;
      }

      // No default
    }
  });

  let problem = new Error("The scan stopped before it was done.");

  worker.on("error", (error: Error) => {
    problem = error;
  });

  // Comes after every message, so the warnings of a scan that fails are not
  // lost.
  worker.on("exit", () => {
    scan.reject(problem);
  });

  try {
    worker.postMessage(toPlainData(request), []);

    return await scan.promise;
  } finally {
    // One that never got its request would wait for it.
    void worker.terminate();
  }
};
