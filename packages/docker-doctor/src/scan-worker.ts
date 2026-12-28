import { parentPort } from "node:worker_threads";

import { scanProject } from "./scan-project";
import type { ScanRequest } from "./scan-project";
import type { ScanMessage } from "./scan-thread";

const post = (message: ScanMessage): void => {
  parentPort?.postMessage(message, []);
};

const asked = Promise.withResolvers<ScanRequest>();

parentPort?.once("message", (request: ScanRequest) => {
  asked.resolve(request);
});

const result = await scanProject(await asked.promise, {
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
