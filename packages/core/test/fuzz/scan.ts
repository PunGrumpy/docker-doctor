import {
  applyIgnores,
  calculateScore,
  createComposeLocator,
  dropRepeats,
  fingerprintDiagnostics,
  isAnalyzableCompose,
  isAnalyzableDockerfile,
  ParseError,
  parseDockerfile,
  parseDockerfileDirectives,
  readComposeFile,
  readComposeIgnores,
  readDockerfileIgnores,
  runComposeFiles,
  runDockerfileRules,
  toJsonReport,
} from "../../src/index";
import type {
  Diagnostic,
  FileIgnores,
  FingerprintedDiagnostic,
} from "../../src/index";

export type InputKind = "compose" | "dockerfile";

export interface FuzzInput {
  kind: InputKind;
  content: string;
  /** Values planted where a secret stands. No reporter may print one. */
  canaries?: readonly string[];
}

const FILE_NAMES: Record<InputKind, string> = {
  compose: "compose.yaml",
  dockerfile: "Dockerfile",
};

export interface Scan {
  analyzed: boolean;
  findings: FingerprintedDiagnostic[];
  suppressed: FingerprintedDiagnostic[];
  warnings: string[];
  json: string;
}

export type Outcome =
  | { kind: "scan"; scan: Scan }
  | { kind: "refused"; message: string }
  | { kind: "crash"; stage: string; name: string; message: string };

class StageError extends Error {
  override readonly name = "StageError";
  readonly stage: string;

  constructor(stage: string, cause: unknown) {
    super(stage, { cause });
    this.stage = stage;
  }
}

const at = <T>(stage: string, run: () => T): T => {
  try {
    return run();
  } catch (error: unknown) {
    throw new StageError(stage, error);
  }
};

interface Checked {
  analyzed: boolean;
  diagnostics: Diagnostic[];
  ignores: FileIgnores;
}

const checkDockerfile = (content: string, file: string): Checked => {
  const instructions = at("parse", () => parseDockerfile(content, file));
  const directives = at("parse", () => parseDockerfileDirectives(content));

  return {
    analyzed: isAnalyzableDockerfile(instructions),
    diagnostics: at("rules", () =>
      runDockerfileRules(
        instructions,
        file,
        [file],
        undefined,
        undefined,
        directives
      )
    ),
    ignores: at("ignores", () => readDockerfileIgnores(content, instructions)),
  };
};

const checkCompose = (content: string, file: string): Checked => {
  const compose = at("parse", () => readComposeFile(content, file));
  const ignores = at("ignores", () => readComposeIgnores(content));
  const locate = at("locator", () => createComposeLocator(content));

  return {
    analyzed: at("rules", () => isAnalyzableCompose(compose.document)),
    diagnostics: at(
      "rules",
      () => runComposeFiles([{ compose, file, locate }]).get(file) ?? []
    ),
    ignores,
  };
};

const scanOnce = ({ kind, content }: FuzzInput): Scan => {
  const file = FILE_NAMES[kind];
  const check = kind === "compose" ? checkCompose : checkDockerfile;
  const { analyzed, diagnostics, ignores } = check(content, file);

  const fingerprinted = at("fingerprint", () =>
    dropRepeats(fingerprintDiagnostics(diagnostics, { [file]: content }))
  );

  const {
    diagnostics: findings,
    suppressed,
    warnings,
  } = at("ignores", () =>
    applyIgnores(fingerprinted, new Map([[file, ignores]]))
  );

  const analyzedFiles = analyzed ? 1 : 0;

  const { label, score } = at("score", () =>
    calculateScore(findings, analyzedFiles)
  );

  const report = at("report", () =>
    toJsonReport({
      analyzedFiles,
      baseline: null,
      diagnostics: findings,
      failures: [],
      label,
      project: { composeFiles: [], dockerfiles: [] },
      score,
      suppressed,
    })
  );

  return {
    analyzed,
    findings,
    json: JSON.stringify({ ...report, timestamp: null }),
    suppressed,
    warnings: warnings.map(({ message }) => message),
  };
};

/** The pipeline of `docker-doctor <dir>` over one file, `--json` included. */
export const scan = (input: FuzzInput): Outcome => {
  try {
    return { kind: "scan", scan: scanOnce(input) };
  } catch (error: unknown) {
    const { cause, stage } =
      error instanceof StageError ? error : new StageError("unknown", error);

    if (stage === "parse" && cause instanceof ParseError) {
      return { kind: "refused", message: cause.message };
    }

    const { message, name } =
      cause instanceof Error ? cause : new Error(String(cause));

    return { kind: "crash", message, name, stage };
  }
};
