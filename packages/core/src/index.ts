export { discoverProject } from "./project-info/discover";

export { parseDockerfile } from "./parsers/dockerfile-parser";

export { parseDockerfileDirectives } from "./parsers/dockerfile-directives";

export {
  createComposeLocator,
  parseCompose,
  readComposeFile,
} from "./parsers/compose-parser";

export { readComposeIgnores } from "./parsers/compose-ignores";

export { parseDotEnv } from "./parsers/dotenv";

export { readDockerfileIgnores } from "./parsers/dockerfile-ignores";

export { applyIgnores, type IgnoreFileWarning } from "./runners/apply-ignores";

export { runDockerfileRules } from "./runners/dockerfile-runner";

export { fingerprintDiagnostics } from "./runners/fingerprint";

export { dropRepeats } from "./runners/drop-repeats";

export { type ScannedDockerfile } from "./runners/compose-builds";

export {
  type ComposeSource,
  runComposeFiles,
  runComposeRules,
} from "./runners/compose-runner";

export {
  isAnalyzableCompose,
  isAnalyzableDockerfile,
} from "./runners/analyzable";

export {
  allRules,
  allDockerfileRules,
  allComposeRules,
  findRule,
  findRuleByName,
} from "./rules/index";

export { defineConfig } from "./config/define-config";

export { loadConfig } from "./config/loader";

export { closestMatch } from "./suggest";

export { calculateScore, type ScoreResult } from "./scoring";

export { ParseError } from "./errors";

export type {
  ComposeMapping,
  ComposeValue,
  Diagnostic,
  DiagnosticSeverity,
  DockerDoctorConfig,
  DockerfileInstruction,
  FileIgnores,
  FingerprintedDiagnostic,
  ProjectInfo,
  RuleCategory,
  RuleSeverity,
  SuppressedDiagnostic,
} from "./types/index";

export {
  type BaselineCounts,
  compareWithBaseline,
  isNewFinding,
} from "./baseline";

export { toJsonReport, type JsonReport, type ReportInput } from "./report";

export { redactComposeLines } from "./rules/redact-compose";

export { redactSecretLines } from "./rules/redact-secrets";
