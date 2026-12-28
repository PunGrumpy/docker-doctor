import type { Diagnostic, JsonReport } from "@docker-doctor/core";

import type { PostScanContext } from "../src/post-scan";

const diagnostic: Diagnostic = {
  category: "Security",
  file: "Dockerfile",
  help: "Add a non-root user.",
  message: "The container runs as root.",
  rule: "docker-doctor/no-root-user",
  severity: "error",
};

const report: JsonReport = {
  analyzedFiles: 1,
  baseline: null,
  diagnostics: [],
  failures: [],
  label: "Good",
  project: { composeFiles: [], dockerfiles: ["Dockerfile"] },
  schemaVersion: 8,
  score: 80,
  suppressed: [],
  timestamp: "2026-01-01T00:00:00.000Z",
};

/** A scan of `rootDir` that found something, so every question follows. */
export const createContext = (rootDir: string): PostScanContext => ({
  diagnostics: [diagnostic],
  ignoredConfig: false,
  report,
  rootDir,
});
