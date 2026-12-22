import { splitNames } from "../parsers/ignore-comment";
import { findRuleByName } from "../rules/index";
import {
  findTextSecrets,
  maskSpans,
  redactSecrets,
} from "../rules/redact-secrets";
import type {
  Diagnostic,
  FileIgnores,
  IgnoreDirective,
  SuppressedDiagnostic,
} from "../types/index";

export interface IgnoreFileWarning {
  file: string;
  line: number;
  message: string;
}

export interface IgnoreResult<T extends Diagnostic = Diagnostic> {
  diagnostics: T[];
  suppressed: (T & SuppressedDiagnostic)[];
  warnings: IgnoreFileWarning[];
}

const MAX_UNKNOWN_NAME_LENGTH = 80;

// Controls, format characters (zero-width, bidi, tag characters) and the line
// and paragraph separators. The warning goes to a terminal, and the name is
// whatever the comment's author typed.
const HIDDEN_CHARS_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u{E0000}-\u{E007F}]+/gu;

const BLANK_RE = /\s/u;

// The text without its hidden characters, so they cannot split a credential
// that would otherwise be masked. One that is a blank parts two words, so it
// stays as a space.
const withoutHiddenCharacters = (text: string): string =>
  text.replaceAll(HIDDEN_CHARS_RE, (hidden) =>
    BLANK_RE.test(hidden) ? " " : ""
  );

// A reason without a secret stays as written, hidden characters included.
const redactReason = (reason: string): string => {
  const plain = withoutHiddenCharacters(reason);
  const masked = redactSecrets(plain);

  return masked === plain ? redactSecrets(reason) : masked;
};

const capName = (name: string): string =>
  name.length > MAX_UNKNOWN_NAME_LENGTH
    ? `${name.slice(0, MAX_UNKNOWN_NAME_LENGTH)}…`
    : name;

// The names are masked as one text, because `--password value` is two names.
// It is read with its commas and with blanks for them. A comma parts a flag
// from its value here, and it can also belong to a password.
const describeUnknownNames = (namesText: string): string => {
  const text = withoutHiddenCharacters(namesText);
  const spaced = text.replaceAll(",", " ");

  const secrets = [
    ...findTextSecrets(text),
    ...(spaced === text ? [] : findTextSecrets(spaced)),
  ];

  const shown = splitNames(maskSpans(text, secrets));
  const unknown = shown.filter((name) => findRuleByName(name) === undefined);
  const noun = unknown.length === 1 ? "rule" : "rules";
  const quoted = unknown.map((name) => `"${capName(name)}"`).join(", ");

  return `unknown ${noun} ${quoted} in an ignore comment`;
};

interface Reason {
  reason: string | null;
}

interface RuleIgnores {
  file: Reason | null;
  lines: Map<number, Reason>;
}

type FileRuleIgnores = Map<string, RuleIgnores>;

const addDirective = (
  ignores: FileRuleIgnores,
  directive: IgnoreDirective,
  ruleKey: string
): void => {
  const entry = ignores.get(ruleKey) ?? { file: null, lines: new Map() };
  const { reason } = directive;

  ignores.set(ruleKey, entry);

  if (directive.scope.kind === "file") {
    entry.file ??= { reason };
  } else if (!entry.lines.has(directive.scope.line)) {
    entry.lines.set(directive.scope.line, { reason });
  }
};

interface IndexedFile {
  ignores: FileRuleIgnores;
  warnings: IgnoreFileWarning[];
}

const indexFile = (
  file: string,
  { directives, warnings }: FileIgnores
): IndexedFile => {
  const ignores: FileRuleIgnores = new Map();
  const fileWarnings = warnings.map((warning) => ({ file, ...warning }));
  // Masking is slow, and a file often repeats one comment many times.
  const messages = new Map<string, string>();

  for (const directive of directives) {
    let hasUnknownName = false;

    for (const name of directive.names) {
      const rule = findRuleByName(name);

      if (rule === undefined) {
        hasUnknownName = true;
      } else {
        addDirective(ignores, directive, rule.key);
      }
    }

    if (hasUnknownName) {
      const { line, namesText } = directive;

      const message =
        messages.get(namesText) ?? describeUnknownNames(namesText);

      messages.set(namesText, message);
      fileWarnings.push({ file, line, message });
    }
  }

  return {
    ignores,
    warnings: fileWarnings.toSorted((a, b) => a.line - b.line),
  };
};

const matchReason = (
  ignores: FileRuleIgnores | undefined,
  diagnostic: Diagnostic
): Reason | null => {
  const entry = ignores?.get(diagnostic.rule);

  if (entry === undefined) {
    return null;
  }

  const onLine =
    diagnostic.line === undefined
      ? undefined
      : entry.lines.get(diagnostic.line);

  return onLine ?? entry.file;
};

/**
 * Splits the final diagnostic list into the findings that count and the ones
 * an ignore comment suppressed, matching each by file, rule and line. A
 * file-wide ignore also covers findings that have no line.
 */
export const applyIgnores = <T extends Diagnostic>(
  diagnostics: T[],
  ignoresByFile: ReadonlyMap<string, FileIgnores>
): IgnoreResult<T> => {
  const indexed = new Map<string, FileRuleIgnores>();
  const warnings: IgnoreFileWarning[] = [];

  for (const [file, fileIgnores] of ignoresByFile) {
    const result = indexFile(file, fileIgnores);

    indexed.set(file, result.ignores);

    for (const warning of result.warnings) {
      warnings.push(warning);
    }
  }

  const live: T[] = [];
  const suppressed: (T & SuppressedDiagnostic)[] = [];

  for (const diagnostic of diagnostics) {
    const match = matchReason(indexed.get(diagnostic.file), diagnostic);

    if (match === null) {
      live.push(diagnostic);
    } else {
      suppressed.push({
        ...diagnostic,
        reason: match.reason === null ? null : redactReason(match.reason),
      });
    }
  }

  return { diagnostics: live, suppressed, warnings };
};
