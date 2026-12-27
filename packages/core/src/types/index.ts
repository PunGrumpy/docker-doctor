export interface DockerfileInstruction {
  instruction: string;
  args: string;
  line: number;
  raw: string;
  /** What escapes a character, when the file sets another one than a backslash. */
  escapeCharacter?: string;
  /** The joined arguments before any inline heredoc content. */
  heredocHeader?: string;
  /** How many lines of `raw` stand before the first heredoc body. */
  heredocStart?: number;
}

export interface DockerfileDirectives {
  syntax?: { value: string; line: number };
  // Set when it is not the backslash.
  escape?: string;
}

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface Diagnostic {
  file: string;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  help: string;
  // Set by the runners from the owning rule; rules never fill it themselves.
  category?: RuleCategory;
  line?: number;
}

export interface SuppressedDiagnostic extends Diagnostic {
  reason: string | null;
}

// A finding with the stable key that matches it across scans. See
// runners/fingerprint.ts.
export interface FingerprintedDiagnostic extends Diagnostic {
  fingerprint: string;
}

export type IgnoreScope =
  | { kind: "file" }
  | { kind: "line"; line: number }
  // The lines of a Dockerfile that a Compose file holds.
  | { kind: "lines"; first: number; last: number };

export interface IgnoreDirective {
  // Rule names as written in the comment, before they are resolved.
  names: string[];
  // The text the names were read from. A secret can span two names, so a
  // warning masks this text and not each name.
  namesText: string;
  reason: string | null;
  // The line of the comment itself.
  line: number;
  scope: IgnoreScope;
}

interface IgnoreWarning {
  line: number;
  message: string;
}

export interface FileIgnores {
  directives: IgnoreDirective[];
  warnings: IgnoreWarning[];
}

export interface ProjectInfo {
  dockerfiles: string[];
  composeFiles: string[];
  dockerignores?: string[];
}

export type RuleCategory =
  | "Security"
  | "Performance"
  | "Best Practices"
  | "Compose"
  | "Image Size";

export type RuleSeverity = DiagnosticSeverity | "off";

export interface RuleDefinition {
  key: string;
  // "file" marks a rule that reports at most once per file, about the file
  // as a whole. Its finding keeps its fingerprint whatever line it points at.
  anchor?: "file";
  category: RuleCategory;
  // "off" is a config-only severity: a rule's own default is always emitting.
  defaultSeverity: DiagnosticSeverity;
  message: string;
  help: string;
}

export interface DockerfileRule extends RuleDefinition {
  /**
   * `instructions` is the complete instruction list of one Dockerfile, in
   * file order — rules may rely on ordering (e.g. stage-level state).
   */
  check: (
    instructions: DockerfileInstruction[],
    file: string,
    context?: {
      /** The build to judge. Undefined for a plain `docker build`. */
      build?: DockerfileBuild;
      directives?: DockerfileDirectives;
      projectFiles?: string[];
      /** Undefined when no Compose file says anything about the image. */
      use?: DockerfileUse;
    }
  ) => Diagnostic[];
}

/**
 * A value in a parsed Compose file. yaml's parse produces scalars, arrays
 * and objects. A YAML tag such as `!!binary` or `!!timestamp` produces a
 * built-in object (a Uint8Array, a Date). The rules never asked for those,
 * so they read them as mappings, through their own keys, as before.
 */
export type ComposeValue =
  | string
  | number
  | boolean
  | null
  | readonly ComposeValue[]
  | ComposeMapping;

export interface ComposeMapping {
  readonly [key: string]: ComposeValue | undefined;
}

/**
 * Maps a path of YAML keys/indices (e.g. `["services", "web"]`) to the
 * 1-based line where that key is defined, or `undefined` when the path does
 * not resolve to a concrete node in the source document. In a file of
 * several YAML documents, `document` is the 0-based index of the one
 * document to look in; without it, the path is looked up in the documents
 * merged as Compose merges them.
 */
export interface ComposeLocator {
  (path: readonly (string | number)[], document?: number): number | undefined;
  /** Where the text at a path is written, which aliases can share. */
  textAt?: (path: readonly (string | number)[]) => ComposeText | undefined;
}

export interface ComposeText {
  /** The first line of a literal block, or the line of the key. */
  line: number;
  /** How many lines a literal block has. Undefined for any other style. */
  literalLines?: number;
}

/**
 * What the Compose files of the scan may do with the image of a Dockerfile.
 * Each counts as true when the scan cannot tell.
 */
export interface DockerfileUse {
  /** Whether a build may stop at any stage of the file. */
  anyStage: boolean;
  /** Whether a container may start with a `command` or an `entrypoint`. */
  setsCommand: boolean;
}

/** How a Compose service builds a Dockerfile. */
export interface DockerfileBuild {
  /** Null for a value that only the environment knows. */
  args: ReadonlyMap<string, string | null>;
  /**
   * The named contexts that take the place of an image, each with the image it
   * stands for. Null for a directory, for the image of another service and for a
   * value that only the environment knows.
   */
  contexts: ReadonlyMap<string, string | null>;
  service: string;
  target?: string;
}

export interface ComposeRule extends RuleDefinition {
  check: (
    composeContent: ComposeValue,
    file: string,
    context?: {
      locate?: ComposeLocator;
      // The whole project when `composeContent` holds only some of its
      // services, as for a base file merged with its override.
      project?: ComposeValue;
    }
  ) => Diagnostic[];
}

export interface DockerDoctorConfig {
  rules?: Record<string, RuleSeverity>;
  categories?: Partial<Record<RuleCategory, RuleSeverity>>;
  ignore?: {
    files?: string[];
  };
}
