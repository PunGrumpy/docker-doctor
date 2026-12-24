import { createHash } from "node:crypto";

import type { ParsedNode } from "yaml";
import {
  isAlias,
  isMap,
  isScalar,
  isSeq,
  LineCounter,
  parseAllDocuments,
} from "yaml";

import {
  getEscapeCharacter,
  withoutLineEnd,
} from "../parsers/dockerfile-directives";
import {
  parseDockerfile,
  textBeforeEscape,
} from "../parsers/dockerfile-parser";
import { allComposeRules, findRule } from "../rules/index";
import { looksSecret } from "../rules/redact-secrets";
import type {
  Diagnostic,
  DockerfileInstruction,
  FingerprintedDiagnostic,
} from "../types/index";
import { redactSubject } from "./redact-subject";

// 64 bits. A collision needs billions of findings in one project.
const FINGERPRINT_LENGTH = 16;
const SEPARATOR = "\u0000";
const WHITESPACE_RUN = /\s+/gu;
const LINE_BREAK = /\r?\n/u;
const REDACTED = "***";

const COMPOSE_RULE_KEYS = new Set(allComposeRules.map((rule) => rule.key));

// What a finding points at, in words that survive an edit elsewhere in the
// file. The line number and the message do not: messages quote line numbers.
type SubjectAt = (line: number) => string;

const collapse = (text: string): string =>
  text.replaceAll(WHITESPACE_RUN, " ").trim();

// A YAML node as text, keys sorted and the value under any secret-named key
// masked, so comments, key order and a rotated secret leave it unchanged.
// redactSubject cannot mask the joined text, because its mapping pattern
// needs each key at the start of a line.
const canonicalText = (node: ParsedNode | null): string => {
  if (isMap(node)) {
    const entries = node.items.map((pair) => {
      const key = isScalar(pair.key) ? String(pair.key.value) : "";
      const value = looksSecret(key) ? REDACTED : canonicalText(pair.value);

      return `${JSON.stringify(key)}:${value}`;
    });

    return `{${entries.toSorted().join(",")}}`;
  }

  if (isSeq(node)) {
    return `[${node.items.map(canonicalText).join(",")}]`;
  }

  if (isScalar(node)) {
    return JSON.stringify(node.value) ?? "null";
  }

  return isAlias(node) ? `*${node.source}` : "null";
};

const itemName = (item: ParsedNode): string =>
  isScalar(item) ? String(item.value) : canonicalText(item);

// The instruction as its lines spell it, with a blank for each line break. The
// parser joins a word that goes on in the next line, and it leaves a `--` out.
// The fingerprints in a saved baseline know neither.
const spelledText = (
  { args, heredocHeader = args, heredocStart, raw }: DockerfileInstruction,
  escapeCharacter: string
): string => {
  const header = raw
    .split("\n")
    .slice(0, heredocStart)
    .map((rawLine) => {
      const line = withoutLineEnd(rawLine);

      return (textBeforeEscape(line, escapeCharacter) ?? line).trim();
    })
    .join(" ");

  // The keyword may stand below a line that holds only the escape character.
  return header.trimStart() + args.slice(heredocHeader.length);
};

const KEYWORD_RE = /^[a-z]+/iu;

// The instruction that starts on the line. A finding on any other line, such as
// the `# syntax=` directive, is named by the text of that line.
const dockerfileSubjects = (content: string, file: string): SubjectAt => {
  const escapeCharacter = getEscapeCharacter(content, file);

  const instructions = new Map(
    parseDockerfile(content, file).map((inst) => [
      inst.line,
      spelledText(inst, escapeCharacter).replace(KEYWORD_RE, inst.instruction),
    ])
  );

  const lines = content.split(LINE_BREAK);

  return (line) => collapse(instructions.get(line) ?? lines[line - 1] ?? "");
};

// A mapping key or a list item, under its parent. Naming every item at every
// depth up front costs time cubic in the depth of a nested file, so a path
// is named only when a finding's line asks for it, and once.
interface PathStep {
  name: () => string;
  parent: PathStep | undefined;
  path?: string;
}

const pathName = (step: PathStep): string => {
  step.path ??=
    step.parent === undefined
      ? step.name()
      : `${pathName(step.parent)}${SEPARATOR}${step.name()}`;

  return step.path;
};

// The outermost key or list item that starts on the line, as a path from the
// document root. A list item is named by its parsed value, not its position
// or source text, so an item inserted above it, a comment inside it or a
// reordered key leaves its name alone.
const composeSubjects = (content: string): SubjectAt => {
  const lineCounter = new LineCounter();

  // The scan has read the file already, so its keys need no second check.
  const docs = parseAllDocuments(content, {
    lineCounter,
    merge: true,
    uniqueKeys: false,
  });

  const steps = new Map<number, PathStep>();

  const record = (node: ParsedNode, step: PathStep): void => {
    const { line } = lineCounter.linePos(node.range[0]);

    if (!steps.has(line)) {
      steps.set(line, step);
    }
  };

  const walk = (node: ParsedNode | null, parent?: PathStep): void => {
    if (isMap(node)) {
      for (const pair of node.items) {
        const key = isScalar(pair.key) ? String(pair.key.value) : "";
        const step = { name: () => key, parent };

        record(pair.key, step);
        walk(pair.value, step);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        const step = { name: () => itemName(item), parent };

        record(item, step);
        walk(item, step);
      }
    }
  };

  for (const doc of "empty" in docs ? [] : docs) {
    walk(doc.contents);
  }

  return (line) => {
    const step = steps.get(line);

    return step === undefined ? "" : pathName(step);
  };
};

const hash = (key: string, occurrence: number): string =>
  createHash("sha256")
    .update(`${key}${SEPARATOR}${occurrence}`)
    .digest("hex")
    .slice(0, FINGERPRINT_LENGTH);

/**
 * Gives each finding a key that stays the same across scans while the code it
 * points at is unchanged: a hash of the rule, the file, the subject (the
 * Dockerfile instruction or Compose key path at the finding's line) and an
 * occurrence index among findings that share all three. Rules marked
 * `anchor: "file"` have an empty subject. A Compose list item that is a
 * mapping is named by its parsed value with secret-named values masked, and
 * every subject passes through redactSubject, so a rotated secret leaves the
 * fingerprint alone.
 */
export const fingerprintDiagnostics = (
  diagnostics: readonly Diagnostic[],
  fileContents: Readonly<Record<string, string>>
): FingerprintedDiagnostic[] => {
  const subjectsByFile = new Map<string, SubjectAt>();

  const subjectOf = (diagnostic: Diagnostic): string => {
    const content = fileContents[diagnostic.file];

    if (
      diagnostic.line === undefined ||
      content === undefined ||
      findRule(diagnostic.rule)?.anchor === "file"
    ) {
      return "";
    }

    let subjects = subjectsByFile.get(diagnostic.file);

    if (subjects === undefined) {
      subjects = COMPOSE_RULE_KEYS.has(diagnostic.rule)
        ? composeSubjects(content)
        : dockerfileSubjects(content, diagnostic.file);
      subjectsByFile.set(diagnostic.file, subjects);
    }

    return redactSubject(subjects(diagnostic.line));
  };

  const entries = diagnostics.map((diagnostic) => ({
    diagnostic,
    fingerprint: "",
    key: [diagnostic.rule, diagnostic.file, subjectOf(diagnostic)].join(
      SEPARATOR
    ),
  }));

  // Occurrences count in line order, not in the order the rules ran.
  const byLine = entries.toSorted(
    (a, b) => (a.diagnostic.line ?? 0) - (b.diagnostic.line ?? 0)
  );

  const seen = new Map<string, number>();

  for (const entry of byLine) {
    const occurrence = seen.get(entry.key) ?? 0;

    seen.set(entry.key, occurrence + 1);
    entry.fingerprint = hash(entry.key, occurrence);
  }

  return entries.map(({ diagnostic, fingerprint }) => ({
    ...diagnostic,
    fingerprint,
  }));
};
