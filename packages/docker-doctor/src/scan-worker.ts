import { parentPort, workerData } from "node:worker_threads";

import { scanProject } from "./scan-project";
import type { ScanRequest } from "./scan-project";
import type { ScanMessage } from "./scan-thread";

const post = (message: ScanMessage): void => {
  parentPort?.postMessage(message, []);
};

const isScanRequest = (data: unknown): data is ScanRequest =>
  typeof data === "object" && data !== null && "rootDir" in data;

const request: unknown = workerData;

if (!isScanRequest(request)) {
  throw new Error("The scan got no request.");
}

post({ kind: "started" });

const result = await scanProject(request, {
  onProject: (project) => {
    post({ kind: "project", project });
  },
  onStatus: (text) => {
    post({ kind: "status", text });
  },
  onWarning: (text) => {
    post({ kind: "warning", text });
  },
});

post({ kind: "result", result });
