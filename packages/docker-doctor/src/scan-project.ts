import fs from "node:fs/promises";
import path from "node:path";

import type {
  ComposeSource,
  Diagnostic,
  FileIgnores,
  FingerprintedDiagnostic,
  ProjectInfo,
  RuleSeverity,
  ScannedDockerfile,
  SuppressedDiagnostic,
} from "@docker-doctor/core";
import {
  applyIgnores,
  createComposeLocator,
  discoverProject,
  dropRepeats,
  fingerprintDiagnostics,
  isAnalyzableCompose,
  isAnalyzableDockerfile,
  parseDockerfile,
  parseDockerfileDirectives,
  parseDotEnv,
  readComposeFile,
  readComposeIgnores,
  readDockerfileIgnores,
  runComposeFiles,
  runDockerfileRules,
} from "@docker-doctor/core";

import { sanitizePath, sanitizeTerminalLine } from "./agents/sanitize";
import { maskFiles } from "./formatters/mask-files";
import type { MaskedFiles } from "./formatters/mask-files";

export interface ScanRequest {
  categories?: Record<string, RuleSeverity>;
  ignoreFiles?: string[];
  // Whether the report quotes the files.
  quotesFiles: boolean;
  // Whether the comments that ignore a finding count.
  readIgnores: boolean;
  rootDir: string;
  rules?: Record<string, RuleSeverity>;
}

export interface ScanEvents {
  // Called once, before any file is read.
  onProject: (project: ProjectInfo) => void;
  onStatus: (text: string) => void;
  onWarning: (message: string) => void;
}

export interface ScanFailure {
  file: string;
  message: string;
}

// One parsed Compose file plus the ignore comments read from it, when the
// scan honours them.
type ComposeRead = ComposeSource & { ignores?: FileIgnores };

interface FileResult {
  // The file had content the rules could check. See isAnalyzableDockerfile
  // and isAnalyzableCompose.
  analyzed: boolean;
  diagnostics: Diagnostic[];
  failure?: ScanFailure;
  file: string;
  // Only files whose ignore comments were read, so never under --no-config.
  ignores?: FileIgnores;
}

interface RulesEngineResult {
  analyzedFileCount: number;
  diagnostics: Diagnostic[];
  failures: ScanFailure[];
  ignores: Map<string, FileIgnores>;
}

// The files are read in parallel and finish in any order. Collecting the
// results afterwards keeps diagnostics and failures in discovery order, so
// two scans of the same project print the same report.
const summarizeFileResults = (results: FileResult[]): RulesEngineResult => {
  const summary: RulesEngineResult = {
    analyzedFileCount: 0,
    diagnostics: [],
    failures: [],
    ignores: new Map(),
  };

  for (const result of results) {
    summary.diagnostics.push(...result.diagnostics);

    if (result.ignores) {
      summary.ignores.set(result.file, result.ignores);
    }

    if (result.failure) {
      summary.failures.push(result.failure);
    }

    if (result.analyzed) {
      summary.analyzedFileCount += 1;
    }
  }

  return summary;
};

const isInsideDirectory = (dir: string, target: string): boolean => {
  const relative = path.relative(dir, target);

  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

// A pull request can commit a symlink under a Dockerfile name. One that
// points outside the checkout would get a runner file read and quoted in the
// report. One that points at a device or a FIFO would stall the read or
// exhaust memory. Only regular files inside the scanned directory are read.
const readScannedFile = async (
  realRootDir: string,
  fullPath: string
): Promise<string> => {
  const realPath = await fs.realpath(fullPath);
  const stats = await fs.stat(realPath);

  if (!stats.isFile()) {
    throw new Error("not a regular file");
  }

  if (!isInsideDirectory(realRootDir, realPath)) {
    throw new Error("links outside the scanned directory");
  }

  return await fs.readFile(realPath, "utf-8");
};

type DotEnv = ReadonlyMap<string, string>;

// Compose interpolates a Compose file with the `.env` file in its directory.
// It is read like a Compose file, and a scan without one goes on. It holds
// secrets, so a warning names it but never quotes it.
const readDotEnv = async (
  realRootDir: string,
  rootDir: string,
  directory: string,
  onWarning: ScanEvents["onWarning"]
): Promise<DotEnv | undefined> => {
  const file = path.posix.join(directory, ".env");
  const fullPath = path.join(rootDir, file);

  const skip = (reason: string): void => {
    onWarning(
      `Warning: Skipped ${sanitizeTerminalLine(file)} for interpolation: ${reason}`
    );
  };

  try {
    await fs.lstat(fullPath);
  } catch {
    return undefined;
  }

  // `lstat` sees a dangling link, which only following it shows.
  try {
    await fs.stat(fullPath);
  } catch {
    skip("a link to a file that does not exist");

    return undefined;
  }

  try {
    return parseDotEnv(await readScannedFile(realRootDir, fullPath), file);
  } catch (error: unknown) {
    // A file system error quotes the absolute path, which tells the reader
    // nothing about the repository and shows the host's layout.
    skip(
      error instanceof Error && !("code" in error)
        ? error.message
        : "it cannot be read"
    );

    return undefined;
  }
};

const runRulesEngine = async (
  { categories, readIgnores, rootDir, rules }: ScanRequest,
  project: ProjectInfo,
  fileContents: Record<string, string>,
  { onStatus, onWarning }: ScanEvents
): Promise<RulesEngineResult> => {
  const projectFiles = [
    ...project.dockerfiles,
    ...project.composeFiles,
    ...(project.dockerignores ?? []),
  ];

  // The root itself may sit behind a link, such as macOS's /var, so files
  // are compared against its resolved path.
  const realRootDir = await fs.realpath(rootDir);

  onStatus(`Analyzing ${project.dockerfiles.length} Dockerfile(s)...`);

  const dockerfiles = new Map<string, ScannedDockerfile>();

  const dockerfileResults = await Promise.all(
    project.dockerfiles.map(async (df): Promise<FileResult> => {
      const fullPath = path.join(rootDir, df);

      try {
        const content = await readScannedFile(realRootDir, fullPath);
        fileContents[df] = content;
        const instructions = parseDockerfile(content, df);
        const directives = parseDockerfileDirectives(content);
        dockerfiles.set(df, { directives, instructions });

        return {
          analyzed: isAnalyzableDockerfile(instructions),
          diagnostics: runDockerfileRules(
            instructions,
            df,
            projectFiles,
            rules,
            categories,
            directives
          ),
          file: df,
          ignores: readIgnores
            ? readDockerfileIgnores(content, instructions)
            : undefined,
        };
      } catch (error: unknown) {
        // A file we could not read or parse has not been checked. The
        // caller refuses to report such a run as clean.
        const msg = error instanceof Error ? error.message : String(error);
        onWarning(
          `Failed to analyze Dockerfile ${sanitizeTerminalLine(df)}: ${msg}`
        );

        return {
          analyzed: false,
          diagnostics: [],
          failure: { file: df, message: msg },
          file: df,
        };
      }
    })
  );

  onStatus(`Analyzing ${project.composeFiles.length} Compose file(s)...`);

  // Each directory's `.env` is read once, however many files it serves.
  const dotEnvs = new Map<string, Promise<DotEnv | undefined>>();

  const dotEnvFor = async (
    composeFile: string
  ): Promise<DotEnv | undefined> => {
    const directory = path.posix.dirname(composeFile);

    const dotEnv =
      dotEnvs.get(directory) ??
      readDotEnv(realRootDir, rootDir, directory, onWarning);

    dotEnvs.set(directory, dotEnv);

    return await dotEnv;
  };

  const composeReads = await Promise.all(
    project.composeFiles.map(async (cf): Promise<ComposeRead | ScanFailure> => {
      const fullPath = path.join(rootDir, cf);

      try {
        const content = await readScannedFile(realRootDir, fullPath);
        fileContents[cf] = content;

        return {
          compose: readComposeFile(content, cf),
          dotenv: await dotEnvFor(cf),
          file: cf,
          ignores: readIgnores ? readComposeIgnores(content) : undefined,
          locate: createComposeLocator(content),
        };
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        onWarning(
          `Failed to analyze Compose file ${sanitizeTerminalLine(cf)}: ${msg}`
        );

        return { file: cf, message: msg };
      }
    })
  );

  // A base file and its override are judged together, so the rules run
  // once every Compose file is parsed.
  const composeSources = composeReads.filter(
    (read): read is ComposeRead => "compose" in read
  );

  const composeDiagnostics = runComposeFiles(
    composeSources,
    {
      categoriesConfig: categories,
      dockerfiles,
      projectFiles,
      rulesConfig: rules,
    },
    (message) => {
      onWarning(`Warning: ${sanitizeTerminalLine(message)}`);
    }
  );

  const composeResults = composeReads.map((read): FileResult =>
    "compose" in read
      ? {
          analyzed: isAnalyzableCompose(read.compose.document),
          diagnostics: composeDiagnostics.get(read.file) ?? [],
          file: read.file,
          ignores: read.ignores,
        }
      : { analyzed: false, diagnostics: [], failure: read, file: read.file }
  );

  // The services say how each Dockerfile is built, and a Dockerfile answers for
  // what that does to it.
  const builtResults = dockerfileResults.map((result) => ({
    ...result,
    diagnostics: [
      ...result.diagnostics,
      ...(composeDiagnostics.get(result.file) ?? []),
    ],
  }));

  return summarizeFileResults([...builtResults, ...composeResults]);
};

export interface ScanResult {
  analyzedFileCount: number;
  diagnostics: FingerprintedDiagnostic[];
  failures: ScanFailure[];
  // Empty unless the report quotes the files.
  maskedFiles: MaskedFiles;
  project: ProjectInfo;
  suppressed: (FingerprintedDiagnostic & SuppressedDiagnostic)[];
}

export const scanProject = async (
  request: ScanRequest,
  events: ScanEvents
): Promise<ScanResult> => {
  const project = await discoverProject(request.rootDir, {
    ignoreFiles: request.ignoreFiles,
    onSkippedDirectory: (skippedDir) => {
      events.onWarning(
        `Warning: skipped unreadable directory ${sanitizeTerminalLine(skippedDir)} (permission denied)`
      );
    },
  });

  events.onProject(project);

  const fileContents: Record<string, string> = {};

  const { analyzedFileCount, failures, ...engine } = await runRulesEngine(
    request,
    project,
    fileContents,
    events
  );

  // Fingerprinted before the ignore comments split the list, so an
  // ignore on one of two identical findings renumbers neither.
  const { diagnostics, suppressed, warnings } = applyIgnores(
    dropRepeats(fingerprintDiagnostics(engine.diagnostics, fileContents)),
    engine.ignores
  );

  for (const { file, line, message } of warnings) {
    // The path comes from the scanned tree, so it is flattened like the
    // message before it reaches stderr.
    events.onWarning(`Warning: ${sanitizePath(file)}:${line}: ${message}`);
  }

  return {
    analyzedFileCount,
    diagnostics,
    failures,
    maskedFiles: request.quotesFiles
      ? maskFiles(fileContents, diagnostics, project)
      : new Map(),
    project,
    suppressed,
  };
};
